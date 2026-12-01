/**
 * 生成插件图标 media/icon.png（128×128）。
 *
 * 纯手写 PNG 编码，不引图形库：图标只有圆角矩形 + 书本形状，
 * 用 4×4 超采样做抗锯齿就够了。
 *
 * 用法：node scripts/make-icon.js
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 128;
const SS = 4; // 超采样倍数

const bgTop = [47, 111, 237];
const bgBottom = [107, 79, 240];
const ribbon = [255, 176, 32];

function roundRect(x, y, w, h, r, px, py) {
	if (px < x || px > x + w || py < y || py > y + h) {
		return false;
	}
	const dx = Math.max(x + r - px, 0, px - (x + w - r));
	const dy = Math.max(y + r - py, 0, py - (y + h - r));
	return dx * dx + dy * dy <= r * r;
}

function triangle(px, py, ax, ay, bx, by, cx, cy) {
	const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
	const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
	const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
	const neg = d1 < 0 || d2 < 0 || d3 < 0;
	const pos = d1 > 0 || d2 > 0 || d3 > 0;
	return !(neg && pos);
}

/** 返回该点颜色 [r,g,b,a]，a 为 0-1 */
function shade(x, y) {
	// 背景圆角方块
	if (!roundRect(0, 0, SIZE, SIZE, 28, x, y)) {
		return [0, 0, 0, 0];
	}
	let color;
	const t = y / SIZE;
	color = [
		Math.round(bgTop[0] + (bgBottom[0] - bgTop[0]) * t),
		Math.round(bgTop[1] + (bgBottom[1] - bgTop[1]) * t),
		Math.round(bgTop[2] + (bgBottom[2] - bgTop[2]) * t),
	];

	// 书：白色圆角矩形
	if (roundRect(34, 26, 60, 76, 8, x, y)) {
		color = [255, 255, 255];
		// 书脊：左侧稍暗的一条
		if (x < 43) {
			color = [226, 232, 245];
		}
		// 正文行
		const lineY = [58, 68, 78, 88];
		for (const ly of lineY) {
			if (y >= ly && y <= ly + 3 && x >= 51 && x <= 86) {
				color = [150, 170, 210];
			}
		}
	}

	// 书签丝带
	if (x >= 70 && x <= 80 && y >= 26 && y <= 58) {
		color = ribbon;
	}
	if (y > 58 && y <= 70 && triangle(x, y, 70, 58, 80, 58, 75, 70)) {
		color = ribbon;
	}

	return [...color, 1];
}

const raw = Buffer.alloc(SIZE * SIZE * 4);
for (let py = 0; py < SIZE; py += 1) {
	for (let px = 0; px < SIZE; px += 1) {
		let r = 0;
		let g = 0;
		let b = 0;
		let a = 0;
		for (let sy = 0; sy < SS; sy += 1) {
			for (let sx = 0; sx < SS; sx += 1) {
				const [cr, cg, cb, ca] = shade(px + (sx + 0.5) / SS, py + (sy + 0.5) / SS);
				r += cr * ca;
				g += cg * ca;
				b += cb * ca;
				a += ca;
			}
		}
		const n = SS * SS;
		const alpha = a / n;
		const idx = (py * SIZE + px) * 4;
		raw[idx] = alpha > 0 ? Math.round(r / a) : 0;
		raw[idx + 1] = alpha > 0 ? Math.round(g / a) : 0;
		raw[idx + 2] = alpha > 0 ? Math.round(b / a) : 0;
		raw[idx + 3] = Math.round(alpha * 255);
	}
}

// PNG 编码
let crcTable;
function crc32(buf) {
	if (!crcTable) {
		crcTable = new Uint32Array(256);
		for (let i = 0; i < 256; i += 1) {
			let c = i;
			for (let k = 0; k < 8; k += 1) {
				c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			}
			crcTable[i] = c >>> 0;
		}
	}
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body), 0);
	return Buffer.concat([len, body, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const scanlines = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y += 1) {
	scanlines[y * (SIZE * 4 + 1)] = 0;
	raw.copy(scanlines, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}

const png = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	chunk('IHDR', ihdr),
	chunk('IDAT', zlib.deflateSync(scanlines, { level: 9 })),
	chunk('IEND', Buffer.alloc(0)),
]);

const out = path.join(__dirname, '..', 'media', 'icon.png');
fs.writeFileSync(out, png);
console.log(`icon.png ${SIZE}x${SIZE} → ${out} (${(png.length / 1024).toFixed(1)} KB)`);
