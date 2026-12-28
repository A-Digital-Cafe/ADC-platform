import type { BugBountySeverity } from "../types/project-manager/BugBounty.ts";
import { renderCertificatePdf } from "./certificate-pdf.ts";

export interface BountyCertificateData {
	name: string;
	/** Clave del ticket; no la tiene un reporte recibido por correo. */
	reference?: string | null;
	severity?: BugBountySeverity | null;
	/** Fecha ISO de recepción. */
	reportedAt?: string | null;
	descriptionHash?: string | null;
}

interface CertificateOptions {
	lang: "es" | "en";
	/** Sólo el público remite al log: el privado no figura ahí. */
	isPublic?: boolean;
}

const BOUNTY_LOG_URL = "https://status.adigitalcafe.com/status/bounty";

const TEXTS = {
	es: {
		title: "Certificado de agradecimiento",
		subtitle: "Reporte de seguridad",
		lead: "Agradecemos a",
		body: "por reportar de forma responsable una vulnerabilidad de seguridad en ADC Platform y por mantenerla en reserva hasta su corrección. El reporte fue validado y resuelto.",
		reference: "Referencia",
		severity: "Severidad",
		severities: { low: "Baja", medium: "Media", high: "Alta", critical: "Crítica" },
		reported: "Recibido",
		hash: "SHA-256 del reporte",
		issued: "Emitido",
		verify: "Verificable en",
	},
	en: {
		title: "Certificate of appreciation",
		subtitle: "Security report",
		lead: "We thank",
		body: "for responsibly reporting a security vulnerability in ADC Platform and for keeping it confidential until it was fixed. The report was validated and resolved.",
		reference: "Reference",
		severity: "Severity",
		severities: { low: "Low", medium: "Medium", high: "High", critical: "Critical" },
		reported: "Received",
		hash: "SHA-256 of the report",
		issued: "Issued",
		verify: "Verifiable at",
	},
};

/** La fuente del PDF sólo cubre Latin-1: fuera de eso el nombre saldría con `?`. */
export function canPrintCertificate({ name }: BountyCertificateData): boolean {
	return name.trim().length > 0 && [...name.normalize("NFC")].every((ch) => ch.codePointAt(0)! <= 0xff);
}

export function renderBountyCertificate(data: BountyCertificateData, { lang, isPublic = false }: CertificateOptions): Buffer {
	const t = TEXTS[lang];
	const facts = [
		[t.reference, data.reference],
		[t.severity, data.severity && t.severities[data.severity]],
		[t.reported, data.reportedAt?.slice(0, 10)],
		[t.hash, data.descriptionHash],
		[t.issued, new Date().toISOString().slice(0, 10)],
	];

	return renderCertificatePdf({
		title: t.title,
		subtitle: t.subtitle,
		lead: t.lead,
		name: data.name.normalize("NFC"),
		body: t.body,
		facts: facts.filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`),
		note: isPublic ? `${t.verify} ${BOUNTY_LOG_URL}` : undefined,
	});
}
