export const SUMI_RESOURCE_NAME = "sumi" as const;

/**
 * Scopes del recurso `sumi` (bitfield). Se traducen al rol que Sumi entiende:
 * CHAT → USER, TRUSTED → TRUSTED (sus aportes cuentan como fuente confiable).
 *
 * No hay scope de administración a propósito: el admin de Sumi es el Admin global de la
 * plataforma (`is_admin` de la introspección), no un rol que se reparte. Nadie se asigna sus
 * propios roles, así que un "Sumi Admin" aparte obligaría al Admin a pedírselo a otro Admin.
 */
export const SumiScopes = {
	NONE: 0,
	CHAT: 1,
	TRUSTED: 1 << 1,
	ALL: 1 | (1 << 1),
} as const;
