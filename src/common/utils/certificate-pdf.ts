/**
 * Página única A4 apaisada con el logo y los colores del tema claro de la home. Sin dependencias,
 * igual que `pdf-writer.ts`; el logo es opcional para que un archivo ausente no impida emitir.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { encodeText, serializePdf } from "./pdf-writer.ts";

const WIDTH = 841.89;
const HEIGHT = 595.28;
const BODY_WIDTH = 520;
const LOGO_SIZE = 112;
const LOGO_PATH = path.join("src", "common", "public", "logo_transparent.png");

/** Tokens `crystal-theme` claros con los tonos de la home (70/50), pasados de oklch a sRGB. */
const COLORS = {
	background: "#fdefe0",
	surface: "#fff7e5",
	primary: "#7b1a00",
	accent: "#d83b00",
	muted: "#71675d",
	text: "#111111",
};

/** Anchos AFM de Helvetica y Helvetica-Bold para ASCII 32–126 (milésimas del cuerpo); hacen falta para centrar. */
const WIDTHS = {
	regular: (
		"278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 " +
		"1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 " +
		"333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584"
	)
		.split(" ")
		.map(Number),
	bold: (
		"278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 " +
		"975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 " +
		"333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584"
	)
		.split(" ")
		.map(Number),
};

type Weight = keyof typeof WIDTHS;

export interface CertificatePage {
	title: string;
	subtitle: string;
	lead: string;
	name: string;
	body: string;
	facts: string[];
	note?: string;
}

function textWidth(text: string, size: number, weight: Weight): number {
	let total = 0;
	for (const ch of text) {
		// Una letra acentuada mide lo mismo que su base.
		const code = ch.normalize("NFD").codePointAt(0)!;
		total += WIDTHS[weight][code - 32] ?? 556;
	}
	return (total * size) / 1000;
}

function wrapToWidth(text: string, size: number, maxWidth: number): string[] {
	const lines: string[] = [];
	for (const word of text.split(/\s+/)) {
		const candidate = lines.length ? `${lines.at(-1)} ${word}` : word;
		if (lines.length && textWidth(candidate, size, "regular") <= maxWidth) lines[lines.length - 1] = candidate;
		else lines.push(word);
	}
	return lines;
}

const rgb = (hex: string) => [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(3)).join(" ");

function centered(text: string, y: number, size: number, color: string, weight: Weight = "regular"): string {
	// Un nombre muy largo se achica en vez de salirse de la tarjeta.
	const fitted = Math.min(size, (size * (WIDTH - 140)) / textWidth(text, size, weight));
	const x = (WIDTH - textWidth(text, fitted, weight)) / 2;
	const font = weight === "bold" ? "/F2" : "/F1";
	return `BT ${rgb(color)} rg ${font} ${fitted.toFixed(2)} Tf 1 0 0 1 ${x.toFixed(2)} ${y} Tm (${encodeText(text).toString("latin1")}) Tj ET`;
}

function roundedRect(x: number, y: number, w: number, h: number, r: number): string {
	const k = r * 0.5523;
	const right = x + w;
	const top = y + h;
	return [
		`${x + r} ${y} m ${right - r} ${y} l ${right - r + k} ${y} ${right} ${y + r - k} ${right} ${y + r} c`,
		`${right} ${top - r} l ${right} ${top - r + k} ${right - r + k} ${top} ${right - r} ${top} c`,
		`${x + r} ${top} l ${x + r - k} ${top} ${x} ${top - r + k} ${x} ${top - r} c`,
		`${x} ${y + r} l ${x} ${y + r - k} ${x + r - k} ${y} ${x + r} ${y} c h`,
	].join(" ");
}

/** PNG RGBA de 8 bits sin entrelazado → planos RGB y alfa. Cualquier otra variante: `null`. */
function decodePng(png: Buffer): { width: number; height: number; color: Buffer; alpha: Buffer } | null {
	const width = png.readUInt32BE(16);
	const height = png.readUInt32BE(20);
	if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) return null;

	const idat: Buffer[] = [];
	for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
		if (png.toString("ascii", at + 4, at + 8) === "IDAT") idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
	}

	const raw = inflateSync(Buffer.concat(idat));
	const stride = width * 4;
	const pixels = Buffer.alloc(stride * height);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		for (let x = 0; x < stride; x++) {
			const left = x >= 4 ? pixels[y * stride + x - 4] : 0;
			const up = y ? pixels[(y - 1) * stride + x] : 0;
			const upLeft = y && x >= 4 ? pixels[(y - 1) * stride + x - 4] : 0;
			const p = left + up - upLeft;
			const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
			const paeth = a <= b && a <= c ? left : b <= c ? up : upLeft;
			const predictor = [0, left, up, (left + up) >> 1, paeth][filter];
			pixels[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + predictor) & 0xff;
		}
	}

	const color = Buffer.alloc(width * height * 3);
	const alpha = Buffer.alloc(width * height);
	for (let i = 0; i < width * height; i++) {
		pixels.copy(color, i * 3, i * 4, i * 4 + 3);
		alpha[i] = pixels[i * 4 + 3];
	}
	return { width, height, color, alpha };
}

function stream(dictionary: string, data: Buffer): Buffer {
	return Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);
}

let logoCache: Buffer[] | null | undefined;

/** Objetos 6 (imagen) y 7 (su máscara de transparencia); se decodifica una sola vez. */
function logoObjects(): Buffer[] | null {
	if (logoCache !== undefined) return logoCache;
	try {
		const image = decodePng(readFileSync(path.resolve(LOGO_PATH)));
		if (!image) return (logoCache = null);
		const dict = `/Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /BitsPerComponent 8 /Filter /FlateDecode`;
		logoCache = [
			stream(`${dict} /ColorSpace /DeviceRGB /SMask 7 0 R`, deflateSync(image.color)),
			stream(`${dict} /ColorSpace /DeviceGray`, deflateSync(image.alpha)),
		];
	} catch {
		logoCache = null;
	}
	return logoCache;
}

export function renderCertificatePdf(page: CertificatePage): Buffer {
	const logo = logoObjects();
	const mid = WIDTH / 2;
	const ops = [
		`${rgb(COLORS.background)} rg 0 0 ${WIDTH} ${HEIGHT} re f`,
		`${rgb(COLORS.surface)} rg ${rgb(COLORS.accent)} RG 1.2 w ${roundedRect(28, 28, WIDTH - 56, HEIGHT - 56, 10)} B`,
		logo ? `q ${LOGO_SIZE} 0 0 ${LOGO_SIZE} ${mid - LOGO_SIZE / 2} 430 cm /Logo Do Q` : "",
		// El logo está cortado recto abajo: la línea es el borde sobre el que se asoma.
		`${rgb(COLORS.primary)} RG 2 w ${mid - 90} 430 m ${mid + 90} 430 l S`,
		centered("Abby's Digital Cafe", 410, 11, COLORS.muted),
		centered(page.title, 368, 28, COLORS.primary, "bold"),
		centered(page.subtitle, 346, 13, COLORS.muted),
		centered(page.lead, 308, 12, COLORS.text),
		centered(page.name, 272, 30, COLORS.accent, "bold"),
		...wrapToWidth(page.body, 12.5, BODY_WIDTH).map((line, i) => centered(line, 238 - i * 18, 12.5, COLORS.text)),
		...page.facts.map((fact, i) => centered(fact, 160 - i * 15, 10, COLORS.muted)),
		centered("adigitalcafe.com", 62, 11, COLORS.primary, "bold"),
		page.note ? centered(page.note, 45, 9, COLORS.muted) : "",
	];

	const xobjects = logo ? "/XObject << /Logo 6 0 R >>" : "";
	const font = (name: string) => Buffer.from(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`, "latin1");

	return serializePdf([
		Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
		Buffer.from("<< /Type /Pages /Count 1 /Kids [3 0 R] >>", "latin1"),
		Buffer.from(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${WIDTH} ${HEIGHT}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> ${xobjects} >> /Contents ${logo ? 8 : 6} 0 R >>`,
			"latin1"
		),
		font("Helvetica"),
		font("Helvetica-Bold"),
		...(logo ?? []),
		stream("", Buffer.from(ops.filter(Boolean).join("\n"), "latin1")),
	]);
}
