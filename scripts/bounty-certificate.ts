/**
 * Certificado para un reporte que no entró por un ticket (p. ej. por correo). Emitirlo recién con el
 * fallo corregido: el texto lo afirma.
 *
 * bun scripts/bounty-certificate.ts --name "Nombre" [--lang en] [--severity medium] [--reported 2026-12-28] [--ref X] [--out x.pdf]
 */
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { BUG_BOUNTY_SEVERITIES, type BugBountySeverity } from "../src/common/types/project-manager/BugBounty.ts";
import { canPrintCertificate, renderBountyCertificate } from "../src/common/utils/bounty-certificate.ts";

const { values } = parseArgs({
	options: {
		name: { type: "string" },
		lang: { type: "string", default: "es" },
		severity: { type: "string" },
		reported: { type: "string" },
		ref: { type: "string" },
		out: { type: "string", default: "adc-certificate.pdf" },
	},
});

const severity = values.severity as BugBountySeverity | undefined;
const data = { name: values.name ?? "", severity, reportedAt: values.reported, reference: values.ref };

if (!canPrintCertificate(data)) throw new Error("Falta --name, o tiene caracteres fuera de Latin-1");
if (severity && !BUG_BOUNTY_SEVERITIES.includes(severity)) throw new Error(`--severity: ${BUG_BOUNTY_SEVERITIES.join(" | ")}`);

await writeFile(values.out, renderBountyCertificate(data, { lang: values.lang === "en" ? "en" : "es" }));
console.log(`Certificado escrito en ${values.out}`);
