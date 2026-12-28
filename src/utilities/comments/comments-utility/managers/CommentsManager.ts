import { randomUUID } from "node:crypto";
import type { Model } from "mongoose";
import type { Comment, CommentDraft, CommentLabel, CommentsPage } from "@common/types/comments/Comment.js";
import {
	COMMENT_MAX_ATTACHMENTS,
	COMMENT_MAX_BLOCKS,
	COMMENT_MAX_DEPTH,
	COMMENT_REACTION_MAX_EMOJI_LENGTH,
} from "@common/types/comments/Comment.js";
import type { Block } from "@common/ADC/types/learning.js";
import { extractAttachmentIdsFromBlocks, sanitizeBlocks } from "@common/utils/blocks/sanitize.js";
import { assertOwnedAttachments } from "@common/utils/blocks/attachment-ownership.js";
import type { CommentDoc } from "../schemas/comment.schema.js";
import type { CommentDraftDoc } from "../schemas/draft.schema.js";
import type { AttachmentsManager } from "../../../attachments/attachments-utility/managers/AttachmentsManager.js";
import type { AttachmentDTO } from "@common/types/attachments/Attachment.js";
import { CommentError } from "@common/types/custom-errors/CommentError.ts";
import { DraftsRepository, type DraftKey, type DraftPayload } from "../helpers/drafts.ts";

export type CommentAction = "list" | "create" | "reply" | "edit" | "delete" | "react" | "moderate";

export interface CommentPermissionContext {
	userId: string;
	authorName?: string;
	authorImage?: string | null;
}

export type CommentPermissionChecker = (action: CommentAction, ctx: CommentPermissionContext, comment?: Comment) => Promise<boolean> | boolean;

export interface CommentsManagerOptions {
	commentModel: Model<CommentDoc>;
	draftModel: Model<CommentDraftDoc>;
	attachmentsManager?: AttachmentsManager;
	permissionChecker: CommentPermissionChecker;
	maxThreadDepth?: number;
	maxBlocksPerComment?: number;
	editWindowMs?: number | null;
	attachmentsKernelKey?: symbol;
}

export interface CreateInput {
	targetType: string;
	targetId: string;
	parentId?: string | null;
	blocks: Block[];
	attachmentIds?: string[];
	label?: CommentLabel;
	meta?: Record<string, unknown>;
}

export interface UpdateInput {
	blocks: Block[];
	attachmentIds?: string[];
}

export interface ListOptions {
	targetType: string;
	targetId: string;
	parentId?: string | null;
	cursor?: string | null;
	limit?: number;
}

export interface ThreadOptions {
	cursor?: string | null;
	limit?: number;
}

/** Proyección cruda de un comentario propio para el export de datos personales. */
export interface AuthoredCommentExport {
	id: string;
	targetType: string;
	targetId: string;
	parentId: string | null;
	threadRootId: string;
	depth: number;
	blocks: Block[];
	attachmentIds: string[];
	label: CommentLabel | null;
	createdAt: string;
	updatedAt: string | null;
	edited: boolean;
	deleted: boolean;
}

type AuthoredCommentDoc = Pick<
	CommentDoc,
	| "_id"
	| "targetType"
	| "targetId"
	| "parentId"
	| "threadRootId"
	| "depth"
	| "blocks"
	| "attachmentIds"
	| "label"
	| "createdAt"
	| "updatedAt"
	| "edited"
	| "deleted"
>;

const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;
/** Tope duro del export por autor: acota el trabajo aunque el caller pida más. */
const MAX_AUTHOR_EXPORT = 1000;
// Caracteres de control C0 (\u0000–\u001F) y DEL (\u007F) no permitidos en emojis.
// eslint-disable-next-line no-control-regex
const EMOJI_DENY = /[\u0000-\u001F\u007F]/;

function clampLimit(limit?: number): number {
	if (!limit || !Number.isFinite(limit) || limit <= 0) return DEFAULT_PAGE_LIMIT;
	return Math.min(MAX_PAGE_LIMIT, Math.floor(limit));
}

function err(
	status: number,
	code:
		| "COMMENT_FORBIDDEN"
		| "COMMENT_NOT_FOUND"
		| "COMMENT_PARENT_NOT_FOUND"
		| "COMMENT_PARENT_MISMATCH"
		| "COMMENT_DEPTH_EXCEEDED"
		| "COMMENT_EMPTY"
		| "COMMENT_TOO_MANY_ATTACHMENTS"
		| "COMMENT_ATTACHMENTS_DISABLED"
		| "COMMENT_BAD_ATTACHMENT"
		| "COMMENT_ATTACHMENT_NOT_OWNED"
		| "COMMENT_EDIT_WINDOW_CLOSED"
		| "COMMENT_BAD_EMOJI",
	message: string
): CommentError {
	return new CommentError(status, code, message);
}

export class CommentsManager {
	readonly #model: Model<CommentDoc>;
	readonly #drafts: DraftsRepository;
	readonly #attachments?: AttachmentsManager;
	readonly #permissionChecker: CommentPermissionChecker;
	readonly #maxDepth: number;
	readonly #maxBlocks: number;
	readonly #editWindowMs: number | null;
	readonly #attachmentsKernelKey: symbol | undefined;

	constructor(opts: CommentsManagerOptions) {
		this.#model = opts.commentModel;
		this.#maxBlocks = opts.maxBlocksPerComment ?? COMMENT_MAX_BLOCKS;
		this.#drafts = new DraftsRepository(opts.draftModel, this.#maxBlocks);
		this.#attachments = opts.attachmentsManager;
		this.#permissionChecker = opts.permissionChecker;
		this.#maxDepth = opts.maxThreadDepth ?? COMMENT_MAX_DEPTH;
		this.#editWindowMs = opts.editWindowMs ?? null;
		this.#attachmentsKernelKey = opts.attachmentsKernelKey;
	}

	async #checkPermission(action: CommentAction, ctx: CommentPermissionContext, comment?: Comment): Promise<void> {
		const ok = await this.#permissionChecker(action, ctx, comment);
		if (!ok) throw err(403, "COMMENT_FORBIDDEN", `No autorizado para acción "${action}"`);
	}

	async #validateAttachments(
		ctx: CommentPermissionContext,
		blocks: Block[],
		extra: string[] = []
	): Promise<{ ids: string[]; dtos: AttachmentDTO[] }> {
		const fromBlocks = extractAttachmentIdsFromBlocks(blocks);
		const all = Array.from(new Set([...fromBlocks, ...extra]));
		if (!all.length) return { ids: [], dtos: [] };
		if (all.length > COMMENT_MAX_ATTACHMENTS) {
			throw err(400, "COMMENT_TOO_MANY_ATTACHMENTS", `Máximo ${COMMENT_MAX_ATTACHMENTS} adjuntos por comentario`);
		}
		if (!this.#attachments) {
			throw err(400, "COMMENT_ATTACHMENTS_DISABLED", "Este servicio no soporta adjuntos en comentarios");
		}
		const found = await this.#attachments.getMany(ctx as any, all);
		// Regla compartida: existencia + uploader == autor (ver @common/utils/blocks/attachment-ownership)
		assertOwnedAttachments({ requestedIds: all, found, userId: ctx.userId, errorPrefix: "COMMENT" });
		return { ids: all, dtos: found.map((f) => this.#attachments!.toDto(f)) };
	}

	async create(ctx: CommentPermissionContext, input: CreateInput): Promise<Comment> {
		const parentId = input.parentId ?? null;
		await this.#checkPermission(parentId ? "reply" : "create", ctx);

		const sanitized = sanitizeBlocks(input.blocks, { maxBlocks: this.#maxBlocks });
		if (!sanitized.length) throw err(400, "COMMENT_EMPTY", "El comentario no puede estar vacío");

		let parent: CommentDoc | null = null;
		if (parentId) {
			parent = await this.#model.findById(parentId).lean<CommentDoc>();
			if (!parent || parent.deleted) throw err(404, "COMMENT_PARENT_NOT_FOUND", "Comentario padre no encontrado");
			if (parent.targetType !== input.targetType || parent.targetId !== input.targetId) {
				throw err(400, "COMMENT_PARENT_MISMATCH", "El comentario padre pertenece a otro recurso");
			}
		}
		const depth = parent ? parent.depth + 1 : 0;
		if (depth > this.#maxDepth) {
			throw err(400, "COMMENT_DEPTH_EXCEEDED", `Profundidad máxima de hilo: ${this.#maxDepth}`);
		}

		const { ids: attachmentIds } = await this.#validateAttachments(ctx, sanitized, input.attachmentIds ?? []);

		const id = randomUUID();
		const threadRootId = parent ? parent.threadRootId : id;
		const now = new Date();

		const doc: CommentDoc = {
			_id: id,
			targetType: input.targetType,
			targetId: input.targetId,
			parentId,
			threadRootId,
			depth,
			authorId: ctx.userId,
			authorName: ctx.authorName,
			authorImage: ctx.authorImage,
			blocks: sanitized,
			attachmentIds,
			reactions: {},
			replyCount: 0,
			label: input.label,
			meta: input.meta,
			createdAt: now,
			edited: false,
			deleted: false,
		};

		await this.#model.create(doc);

		if (parent) {
			await this.#model.updateOne({ _id: parent._id }, { $inc: { replyCount: 1 } });
		}

		// borra el draft asociado
		await this.#drafts.deleteForCreate(ctx.userId, {
			targetType: input.targetType,
			targetId: input.targetId,
			parentId,
		});

		return this.#hydrate(ctx, [doc]).then((arr) => arr[0]);
	}

	async update(ctx: CommentPermissionContext, commentId: string, input: UpdateInput): Promise<Comment> {
		const doc = await this.#model.findById(commentId).lean<CommentDoc>();
		if (!doc || doc.deleted) throw err(404, "COMMENT_NOT_FOUND", "Comentario no encontrado");
		const comment = this.#docToCommentNoAttachments(doc);
		await this.#checkPermission("edit", ctx, comment);

		if (this.#editWindowMs && Date.now() - doc.createdAt.getTime() > this.#editWindowMs) {
			throw err(403, "COMMENT_EDIT_WINDOW_CLOSED", "Ya no se puede editar este comentario");
		}

		const sanitized = sanitizeBlocks(input.blocks, { maxBlocks: this.#maxBlocks });
		if (!sanitized.length) throw err(400, "COMMENT_EMPTY", "El comentario no puede estar vacío");
		const { ids: attachmentIds } = await this.#validateAttachments(ctx, sanitized, input.attachmentIds ?? []);

		const updatedAt = new Date();
		await this.#model.updateOne({ _id: commentId }, { $set: { blocks: sanitized, attachmentIds, edited: true, updatedAt } });
		const updatedDoc = { ...doc, blocks: sanitized, attachmentIds, edited: true, updatedAt };

		// GC: adjuntos que estaban antes y ya no están referenciados por nadie.
		const removed = (doc.attachmentIds ?? []).filter((id) => !attachmentIds.includes(id));
		if (removed.length) await this.#cleanupOrphanedAttachments(ctx, removed, commentId, doc.targetType, doc.targetId);

		await this.#drafts.deleteForEdit(ctx.userId, { targetType: doc.targetType, targetId: doc.targetId, parentId: doc.parentId }, commentId);

		return this.#hydrate(ctx, [updatedDoc]).then((arr) => arr[0]);
	}

	async delete(ctx: CommentPermissionContext, commentId: string): Promise<void> {
		const doc = await this.#model.findById(commentId).lean<CommentDoc>();
		if (!doc) return;
		const comment = this.#docToCommentNoAttachments(doc);
		await this.#checkPermission("delete", ctx, comment);

		const referencedAttachmentIds = doc.attachmentIds ?? [];

		if (doc.replyCount > 0) {
			// soft delete preservando hilo
			await this.#model.updateOne(
				{ _id: commentId },
				{
					$set: {
						deleted: true,
						blocks: [],
						attachmentIds: [],
						reactions: {},
						label: undefined,
						meta: undefined,
					},
				}
			);
			if (referencedAttachmentIds.length) {
				await this.#cleanupOrphanedAttachments(ctx, referencedAttachmentIds, commentId, doc.targetType, doc.targetId);
			}
			return;
		}

		await this.#model.deleteOne({ _id: commentId });
		if (doc.parentId) {
			await this.#model.updateOne({ _id: doc.parentId, replyCount: { $gt: 0 } }, { $inc: { replyCount: -1 } });
		}
		if (referencedAttachmentIds.length) {
			await this.#cleanupOrphanedAttachments(ctx, referencedAttachmentIds, commentId, doc.targetType, doc.targetId);
		}
	}

	async react(ctx: CommentPermissionContext, commentId: string, emoji: string): Promise<Comment> {
		const cleaned = this.#validateEmoji(emoji);
		const doc = await this.#model.findById(commentId).lean<CommentDoc>();
		if (!doc || doc.deleted) throw err(404, "COMMENT_NOT_FOUND", "Comentario no encontrado");
		const comment = this.#docToCommentNoAttachments(doc);
		await this.#checkPermission("react", ctx, comment);
		await this.#model.updateOne({ _id: commentId }, { $addToSet: { [`reactions.${cleaned}`]: ctx.userId } });
		const refreshed = await this.#model.findById(commentId).lean<CommentDoc>();
		return this.#hydrate(ctx, [refreshed!]).then((arr) => arr[0]);
	}

	async unreact(ctx: CommentPermissionContext, commentId: string, emoji: string): Promise<Comment> {
		const cleaned = this.#validateEmoji(emoji);
		const doc = await this.#model.findById(commentId).lean<CommentDoc>();
		if (!doc || doc.deleted) throw err(404, "COMMENT_NOT_FOUND", "Comentario no encontrado");
		const comment = this.#docToCommentNoAttachments(doc);
		await this.#checkPermission("react", ctx, comment);
		await this.#model.updateOne({ _id: commentId }, { $pull: { [`reactions.${cleaned}`]: ctx.userId } });
		// limpia clave si quedó vacía
		await this.#model.updateOne({ _id: commentId, [`reactions.${cleaned}`]: { $size: 0 } }, { $unset: { [`reactions.${cleaned}`]: "" } });
		const refreshed = await this.#model.findById(commentId).lean<CommentDoc>();
		return this.#hydrate(ctx, [refreshed!]).then((arr) => arr[0]);
	}

	async list(ctx: CommentPermissionContext, opts: ListOptions): Promise<CommentsPage> {
		await this.#checkPermission("list", ctx);
		const limit = clampLimit(opts.limit);
		// `parentId === undefined` significa "todos los comentarios del target" (flat),
		// para que las replies viajen junto a los roots y el cliente arme el árbol.
		// Así las replies de un comentario soft-deleted siguen siendo visibles.
		// Si se pasa explícitamente `null` o un string, se filtra por ese parentId.
		const filter: Record<string, unknown> = {
			targetType: opts.targetType,
			targetId: opts.targetId,
		};
		if (opts.parentId !== undefined) filter.parentId = opts.parentId;
		if (opts.cursor) filter._id = { $lt: opts.cursor };
		const docs = await this.#model
			.find(filter)
			.sort({ _id: -1 })
			.limit(limit + 1)
			.lean<CommentDoc[]>();
		const hasMore = docs.length > limit;
		const slice = docs.slice(0, limit);
		const items = await this.#hydrate(ctx, slice);
		return { items, nextCursor: hasMore ? String(slice.at(-1)?._id) : null };
	}

	/** `target` es obligatorio: el permiso se evalúa sobre él, así que el hilo tiene que pertenecerle. */
	async getThread(
		ctx: CommentPermissionContext,
		target: { targetType: string; targetId: string },
		threadRootId: string,
		opts: ThreadOptions = {}
	): Promise<CommentsPage> {
		await this.#checkPermission("list", ctx);
		const limit = clampLimit(opts.limit);
		const filter: Record<string, unknown> = { targetType: target.targetType, targetId: target.targetId, threadRootId };
		if (opts.cursor) filter._id = { $gt: opts.cursor };
		const docs = await this.#model
			.find(filter)
			.sort({ _id: 1 })
			.limit(limit + 1)
			.lean<CommentDoc[]>();
		const hasMore = docs.length > limit;
		const slice = docs.slice(0, limit);
		const items = await this.#hydrate(ctx, slice);
		return { items, nextCursor: hasMore ? String(slice.at(-1)?._id) : null };
	}

	async getById(ctx: CommentPermissionContext, commentId: string): Promise<Comment | null> {
		await this.#checkPermission("list", ctx);
		const doc = await this.#model.findById(commentId).lean<CommentDoc>();
		if (!doc) return null;
		return this.#hydrate(ctx, [doc]).then((arr) => arr[0]);
	}

	async count(ctx: CommentPermissionContext, target: { targetType: string; targetId: string }): Promise<number> {
		await this.#checkPermission("list", ctx);
		return this.#model.countDocuments({ targetType: target.targetType, targetId: target.targetId, deleted: false });
	}

	// ---------------- Drafts ----------------

	async saveDraft(ctx: CommentPermissionContext, key: DraftKey, payload: DraftPayload): Promise<CommentDraft> {
		await this.#checkPermission("create", ctx);
		return this.#drafts.save(ctx.userId, key, payload);
	}

	async getDraft(ctx: CommentPermissionContext, key: DraftKey): Promise<CommentDraft | null> {
		// Auth-gate: el draft pertenece al user, pero solo lo dejamos consultar a
		// quien tenga permiso "create" sobre el target (alineado con saveDraft).
		// Esto cierra un side-channel para usuarios que perdieron acceso al recurso.
		await this.#checkPermission("create", ctx);
		return this.#drafts.get(ctx.userId, key);
	}

	async deleteDraft(ctx: CommentPermissionContext, key: DraftKey): Promise<void> {
		await this.#checkPermission("create", ctx);
		await this.#drafts.delete(ctx.userId, key);
	}

	// ---------------- helpers ----------------

	#validateEmoji(emoji: string): string {
		if (typeof emoji !== "string") throw err(400, "COMMENT_BAD_EMOJI", "Emoji inválido");
		const trimmed = emoji.trim();
		if (
			!trimmed ||
			trimmed.length > COMMENT_REACTION_MAX_EMOJI_LENGTH ||
			EMOJI_DENY.test(trimmed) ||
			trimmed.includes(".") ||
			trimmed.includes("$")
		) {
			throw err(400, "COMMENT_BAD_EMOJI", "Emoji inválido");
		}
		return trimmed;
	}

	async #hydrate(ctx: CommentPermissionContext, docs: CommentDoc[]): Promise<Comment[]> {
		if (!docs.length) return [];
		const allIds = new Set<string>();
		for (const d of docs) for (const id of d.attachmentIds) allIds.add(id);
		let dtoMap = new Map<string, AttachmentDTO>();
		if (allIds.size > 0 && this.#attachments) {
			const found = await this.#attachments.getMany(ctx as any, [...allIds]);
			dtoMap = new Map(found.map((a) => [a.id, this.#attachments!.toDto(a)]));
		}
		return docs.map((d) => this.#docToComment(d, dtoMap));
	}

	#docToComment(doc: CommentDoc, dtoMap?: Map<string, AttachmentDTO>): Comment {
		let updatedAt = undefined;
		if (doc.updatedAt) updatedAt = doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : String(doc.updatedAt);
		return {
			id: String(doc._id),
			targetType: doc.targetType,
			targetId: doc.targetId,
			parentId: doc.parentId,
			threadRootId: doc.threadRootId,
			depth: doc.depth,
			authorId: doc.authorId,
			authorName: doc.authorName,
			authorImage: doc.authorImage,
			blocks: doc.deleted ? [] : doc.blocks,
			attachments: doc.attachmentIds.map((id) => dtoMap?.get(id)).filter((x): x is AttachmentDTO => Boolean(x)),
			reactions: doc.reactions ?? {},
			replyCount: doc.replyCount ?? 0,
			label: doc.label,
			meta: doc.meta,
			createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
			updatedAt,
			edited: !!doc.edited,
			deleted: !!doc.deleted,
		};
	}

	#docToCommentNoAttachments(doc: CommentDoc): Comment {
		return this.#docToComment(doc, new Map());
	}

	/**
	 * Borra de S3 + Mongo los adjuntos cuya última referencia era este comentario.
	 * Para cada id, comprueba si algún OTRO comentario (no soft-deleted) del mismo
	 * `target` lo sigue referenciando; si no, lo elimina vía `attachmentsManager`.
	 * Errores individuales se loggean pero no abortan el flujo: la eliminación del
	 * comentario ya está hecha y un adjunto huérfano residual no debe romperla.
	 */
	async #cleanupOrphanedAttachments(
		ctx: CommentPermissionContext,
		attachmentIds: string[],
		excludeCommentId: string,
		targetType: string,
		targetId: string
	): Promise<void> {
		if (!this.#attachments || !attachmentIds.length) return;
		const referencedElsewhere = await this.#model
			.find(
				{
					_id: { $ne: excludeCommentId },
					targetType,
					targetId,
					deleted: false,
					attachmentIds: { $in: attachmentIds },
				},
				{ attachmentIds: 1 }
			)
			.lean<Array<{ attachmentIds: string[] }>>();
		const stillReferenced = new Set<string>();
		for (const c of referencedElsewhere) for (const id of c.attachmentIds) stillReferenced.add(id);
		const toDelete = attachmentIds.filter((id) => !stillReferenced.has(id));
		for (const id of toDelete) {
			try {
				if (this.#attachmentsKernelKey) {
					await this.#attachments.forceDelete(this.#attachmentsKernelKey, id);
				} else {
					await this.#attachments.delete(ctx as any, id);
				}
			} catch {
				// ignorable: el adjunto pudo ya estar borrado; el comentario sigue eliminado.
			}
		}
	}

	/**
	 * ⚠️ Purga masiva de TODOS los comentarios de un target (y sus adjuntos),
	 * sin `permissionChecker`. Para cascadas de confianza (p.ej. purga de cuenta
	 * tras retención). Protegida por la `kernelKey` de adjuntos del bounded
	 * context. Devuelve la cantidad de comentarios eliminados.
	 */
	async purgeByTarget(kernelKey: symbol, targetType: string, targetId: string): Promise<number> {
		if (!this.#attachmentsKernelKey || kernelKey !== this.#attachmentsKernelKey) {
			throw new Error("Acceso denegado: kernel key inválida");
		}
		const docs = await this.#model.find({ targetType, targetId }, { attachmentIds: 1 }).lean<Array<{ attachmentIds?: string[] }>>();
		if (this.#attachments) {
			for (const d of docs) {
				for (const id of d.attachmentIds ?? []) {
					try {
						await this.#attachments.forceDelete(this.#attachmentsKernelKey, id);
					} catch {
						// ignorable: el adjunto pudo ya estar borrado.
					}
				}
			}
		}
		const res = await this.#model.deleteMany({ targetType, targetId });
		return res.deletedCount ?? 0;
	}

	/**
	 * ⚠️ Anonimización masiva de la AUTORÍA de un usuario, sin `permissionChecker`
	 * (cascadas de confianza: purga de cuenta tras retención). Blanquea `authorId`,
	 * borra `authorName` (username denormalizado, que si no sobreviviría en texto
	 * plano al hard delete de la cuenta) y quita su id de las reacciones. El contenido
	 * se conserva —los hilos de terceros siguen legibles—, misma filosofía que la
	 * anonimización de artículos publicados. Protegida por la `kernelKey` del bounded
	 * context. Idempotente. Devuelve la cantidad de comentarios cuya autoría se limpió.
	 */
	async anonymizeByAuthor(kernelKey: symbol, userId: string): Promise<number> {
		if (!this.#attachmentsKernelKey || kernelKey !== this.#attachmentsKernelKey) {
			throw new Error("Acceso denegado: kernel key inválida");
		}
		if (!userId) return 0;

		const res = await this.#model.updateMany({ authorId: userId }, { $set: { authorId: "" }, $unset: { authorName: "" } });

		// Reacciones: los emojis son claves dinámicas de un Mixed, así que no hay `$pull`
		// genérico — se reescriben sólo los docs donde el id aparece en algún array.
		const reacted = await this.#model
			.find(
				{
					$expr: {
						$anyElementTrue: {
							$map: {
								input: { $objectToArray: { $ifNull: ["$reactions", {}] } },
								as: "r",
								in: { $in: [userId, { $cond: [{ $isArray: "$$r.v" }, "$$r.v", []] }] },
							},
						},
					},
				},
				{ reactions: 1 }
			)
			.lean<Array<{ _id: string; reactions?: Record<string, string[]> }>>();
		for (const doc of reacted) {
			const next: Record<string, string[]> = {};
			for (const [emoji, users] of Object.entries(doc.reactions ?? {})) {
				const filtered = (Array.isArray(users) ? users : []).filter((id) => id !== userId);
				if (filtered.length) next[emoji] = filtered;
			}
			await this.#model.updateOne({ _id: doc._id }, { $set: { reactions: next } });
		}

		return res.modifiedCount ?? 0;
	}

	/**
	 * ⚠️ Lectura de TODA la actividad de un autor sin `permissionChecker`, para el export de
	 * datos personales (art. 14 Ley 25.326 / arts. 15 y 20 RGPD). Protegida por la `kernelKey`
	 * del bounded context: sin ese guard sería un enumerador de la actividad de cualquiera.
	 * Devuelve el dato crudo del titular (los más recientes primero, con tope duro) y NO pasa
	 * por la hidratación: resolver adjuntos/avatares aplicaría permisos de terceros y el export
	 * quiere lo que el titular escribió. Las reacciones quedan afuera: son de otros usuarios.
	 */
	async listByAuthor(kernelKey: symbol, userId: string, limit = MAX_AUTHOR_EXPORT): Promise<AuthoredCommentExport[]> {
		if (!this.#attachmentsKernelKey || kernelKey !== this.#attachmentsKernelKey) {
			throw new Error("Acceso denegado: kernel key inválida");
		}
		if (!userId) return [];
		const capped = Number.isFinite(limit) && limit > 0 ? Math.min(MAX_AUTHOR_EXPORT, Math.floor(limit)) : MAX_AUTHOR_EXPORT;

		const docs = await this.#model
			.find(
				{ authorId: userId },
				{
					targetType: 1,
					targetId: 1,
					parentId: 1,
					threadRootId: 1,
					depth: 1,
					blocks: 1,
					attachmentIds: 1,
					label: 1,
					createdAt: 1,
					updatedAt: 1,
					edited: 1,
					deleted: 1,
				}
			)
			.sort({ createdAt: -1 })
			.limit(capped)
			.lean<AuthoredCommentDoc[]>();

		return docs.map((doc) => ({
			id: String(doc._id),
			targetType: doc.targetType,
			targetId: doc.targetId,
			parentId: doc.parentId,
			threadRootId: doc.threadRootId,
			depth: doc.depth,
			blocks: doc.blocks ?? [],
			attachmentIds: doc.attachmentIds ?? [],
			label: doc.label ?? null,
			createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
			updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
			edited: !!doc.edited,
			deleted: !!doc.deleted,
		}));
	}
}
