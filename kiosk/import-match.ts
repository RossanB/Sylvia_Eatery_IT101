import { normalizeName } from "./import-csv.js";

export type CatalogProduct = {
  id: string;
  name: string;
  status: string;
  barcode: string | null;
  sku: string | null;
  aliases: string[];
  packFactor: number | null;
};

export type SourceMapping = {
  sourceName: string;
  kind: string;
  value: string;
  productId: string;
};

export type RowIdentity = {
  sourceName: string;
  originalName: string | null;
  barcode: string | null;
  code: string | null;
  transactionId: string | null;
  lineId: string | null;
};

export type MatchDecision = {
  matchStatus: "mapped" | "suggested" | "ambiguous" | "draft" | "unmatched";
  productId: string | null;
  createDraft: boolean;
  productKey: string | null;
  transactionKey: string | null;
  sourceKey: string | null;
  displayName: string | null;
  incomplete: boolean;
  note: string | null;
};

export type DraftEvidence = {
  barcodes: string[];
  codes: Array<{ sourceName: string; value: string }>;
  names: string[];
  sizes: string[];
  packs: string[];
  variants: string[];
  units: string[];
};

export type MatchContext = {
  sourceName: string;
  importType: string;
  identityComplete: boolean;
  mappings: SourceMapping[];
  products: CatalogProduct[];
  draftByLabel: Map<string, string>;
  draftByBarcode: Map<string, string[]>;
  draftBySourceCode: Map<string, string[]>;
  rejectedDrafts: Set<string>;
  conflictedDrafts: Set<string>;
  cancelledDrafts: Set<string>;
  conflictedByLabel: Map<string, string[]>;
  conflictedByBarcode: Map<string, string[]>;
  conflictedBySourceCode: Map<string, string[]>;
  conflictedNames: Map<string, string[]>;
  cancelledByLabel: Map<string, string[]>;
  cancelledByBarcode: Map<string, string[]>;
  cancelledBySourceCode: Map<string, string[]>;
  cancelledNames: Map<string, string[]>;
  draftEvidence: Map<string, DraftEvidence>;
};

const eligibleTypes = new Set(["catalog", "sales", "inventory_balance"]);

export function identifierText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const text = value.trim();
  return text === "" ? null : text;
}

export function formatName(name: string): string {
  const decimals: string[] = [];
  let text = normalizeName(name).replace(/\d+\.\d+/g, (match) => {
    decimals.push(match);
    return ` decimalsep${decimals.length - 1} `;
  });
  text = text.replace(/\((\d+)\)/g, " pack of $1 ");
  text = text.replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();
  text = text.replace(/decimalsep(\d+)/g, (_, index: string) => decimals[Number(index)] ?? "");
  return text.replace(/(\d+(?:\.\d+)?)\s+(ml|l|g|kg|oz)\b/g, "$1$2");
}

export function sizeToken(name: string | null): string | null {
  if (!name) return null;
  const match = formatName(name).match(/(\d+(?:\.\d+)?)\s*(ml|l|g|kg|oz)\b/);
  return match ? `${match[1]}${match[2]}` : null;
}

export function packToken(name: string | null): string | null {
  if (!name) return null;
  const text = formatName(name);
  const pack = text.match(/\bpack of (\d+)\b|\b(\d+)\s*pack\b|\((\d+)\)/);
  if (pack) return `pack:${pack[1] ?? pack[2] ?? pack[3]}`;
  if (/\b(single|each)\b/.test(text)) return "single";
  return null;
}

export function variantTerms(name: string | null): string[] | null {
  if (!name) return null;
  let text = formatName(name);
  text = text.replace(/(\d+(?:\.\d+)?)\s*(ml|l|g|kg|oz)\b/g, " ");
  text = text.replace(/\bpack of \d+\b|\b\d+\s*pack\b|\b(?:single|each)\b/g, " ");
  return text.split(/\s+/).filter(Boolean).sort();
}

export function variantKey(name: string | null): string | null {
  const terms = variantTerms(name);
  return terms && terms.length > 0 ? terms.join(" ") : null;
}

export function tokensAgree(left: string | null, right: string | null): boolean {
  if (!left || !right) return true;
  const leftSize = sizeToken(left);
  const rightSize = sizeToken(right);
  if ((leftSize || rightSize) && leftSize !== rightSize) return false;
  const leftPack = packToken(left);
  const rightPack = packToken(right);
  if ((leftPack || rightPack) && leftPack !== rightPack) return false;
  const leftTerms = variantTerms(left);
  const rightTerms = variantTerms(right);
  if (!leftTerms || !rightTerms) return true;
  if (leftTerms.length === 0 && rightTerms.length === 0) return true;
  if (leftTerms.length === 0 || rightTerms.length === 0) return false;
  if (leftTerms.length !== rightTerms.length) return false;
  return leftTerms.every((term, index) => term === rightTerms[index]);
}

export function namesCompatible(left: string | null, right: string | null): boolean {
  return tokensAgree(left, right);
}

export function productKey(identity: RowIdentity): string | null {
  if (identity.code) return `code:${identity.code}`;
  if (identity.barcode) return `barcode:${identity.barcode}`;
  if (identity.originalName) return `name:${normalizeName(identity.originalName)}`;
  return null;
}

export function transactionKey(identity: RowIdentity): string | null {
  if (!identity.transactionId) return null;
  return `${identity.sourceName}\n${identity.transactionId}\n${identity.lineId ?? ""}`;
}

export function draftLabel(sourceName: string, key: string): string {
  return `${sourceName}:${key}`;
}

export function displayName(identity: RowIdentity): { name: string | null; incomplete: boolean } {
  if (identity.originalName) return { name: identity.originalName, incomplete: false };
  if (identity.code) return { name: `Incomplete: ${identity.code}`, incomplete: true };
  if (identity.barcode) return { name: `Incomplete: ${identity.barcode}`, incomplete: true };
  return { name: null, incomplete: false };
}

export function mappingKind(sourceKey: string | null): { kind: string; value: string } | null {
  if (!sourceKey) return null;
  const kind = sourceKey.split(":")[0] ?? "";
  const value = kind ? sourceKey.slice(kind.length + 1) : "";
  if (!kind || !value || kind === "txn") return null;
  if (kind !== "code" && kind !== "barcode" && kind !== "name") return null;
  return { kind, value };
}

export function linkIdentity(identity: { code: string | null; barcode: string | null; name: string | null }, sourceKey: string | null): { kind: string; value: string } | null {
  const fromKey = mappingKind(sourceKey);
  if (fromKey) return fromKey;
  if (identity.code) return { kind: "code", value: identity.code };
  if (identity.barcode) return { kind: "barcode", value: identity.barcode };
  if (identity.name) return { kind: "name", value: normalizeName(identity.name) };
  return null;
}

export function emptyDraftEvidence(): DraftEvidence {
  return { barcodes: [], codes: [], names: [], sizes: [], packs: [], variants: [], units: [] };
}

export function evidenceFromIdentity(identity: RowIdentity, unit: string | null = null): DraftEvidence {
  const evidence = emptyDraftEvidence();
  if (identity.barcode) evidence.barcodes.push(identity.barcode);
  if (identity.code) evidence.codes.push({ sourceName: identity.sourceName, value: identity.code });
  if (identity.originalName) evidence.names.push(identity.originalName);
  const size = sizeToken(identity.originalName);
  const pack = packToken(identity.originalName);
  const variant = variantKey(identity.originalName);
  if (size) evidence.sizes.push(size);
  if (pack) evidence.packs.push(pack);
  if (variant) evidence.variants.push(variant);
  if (unit) evidence.units.push(unit);
  return evidence;
}

export function emptyMatchContext(sourceName: string, importType = "catalog"): MatchContext {
  return {
    sourceName,
    importType,
    identityComplete: true,
    mappings: [],
    products: [],
    draftByLabel: new Map(),
    draftByBarcode: new Map(),
    draftBySourceCode: new Map(),
    rejectedDrafts: new Set(),
    conflictedDrafts: new Set(),
    cancelledDrafts: new Set(),
    conflictedByLabel: new Map(),
    conflictedByBarcode: new Map(),
    conflictedBySourceCode: new Map(),
    conflictedNames: new Map(),
    cancelledByLabel: new Map(),
    cancelledByBarcode: new Map(),
    cancelledBySourceCode: new Map(),
    cancelledNames: new Map(),
    draftEvidence: new Map(),
  };
}

function pushIndex(map: Map<string, string[]>, key: string, draftId: string): void {
  map.set(key, [...new Set([...(map.get(key) ?? []), draftId])]);
}

function mergeEvidence(target: DraftEvidence, incoming: DraftEvidence): void {
  target.barcodes.push(...incoming.barcodes);
  target.codes.push(...incoming.codes);
  target.names.push(...incoming.names);
  target.sizes.push(...incoming.sizes);
  target.packs.push(...incoming.packs);
  target.variants.push(...incoming.variants);
  target.units.push(...incoming.units);
}

export function rememberDraft(ctx: MatchContext, identity: RowIdentity, draftId: string, label: string, unit: string | null = null, name: string | null = null): void {
  const productName = name ?? identity.originalName ?? (identity.code ? `Incomplete: ${identity.code}` : identity.barcode ? `Incomplete: ${identity.barcode}` : label);
  if (!ctx.products.some((product) => product.id === draftId)) {
    ctx.products.push({
      id: draftId,
      name: productName,
      status: "draft",
      barcode: null,
      sku: null,
      aliases: [],
      packFactor: unit !== null && unit !== "" && Number.isFinite(Number(unit)) ? Number(unit) : null,
    });
  }
  ctx.draftByLabel.set(label, draftId);
  if (identity.barcode) pushIndex(ctx.draftByBarcode, identity.barcode, draftId);
  if (identity.code) pushIndex(ctx.draftBySourceCode, `${ctx.sourceName}\n${identity.code}`, draftId);
  const current = ctx.draftEvidence.get(draftId) ?? emptyDraftEvidence();
  mergeEvidence(current, evidenceFromIdentity(identity, unit));
  ctx.draftEvidence.set(draftId, current);
}

function distinct(values: string[]): string[] {
  return [...new Set(values)];
}

function productById(products: CatalogProduct[], id: string): CatalogProduct | undefined {
  return products.find((product) => product.id === id);
}

function liveProducts(products: CatalogProduct[]): CatalogProduct[] {
  return products.filter((product) => product.status !== "archived");
}

function mappingHits(ctx: MatchContext, identity: RowIdentity): SourceMapping[] {
  return ctx.mappings.filter((mapping) => {
    if (mapping.sourceName !== ctx.sourceName) return false;
    if (mapping.kind === "code" && identity.code && mapping.value === identity.code) return true;
    if (mapping.kind === "barcode" && identity.barcode && mapping.value === identity.barcode) return true;
    if (mapping.kind === "name" && identity.originalName && formatName(mapping.value) === formatName(identity.originalName)) return true;
    return false;
  });
}

function barcodeHits(products: CatalogProduct[], barcode: string | null): CatalogProduct[] {
  if (!barcode) return [];
  return products.filter((product) => product.barcode === barcode);
}

function nameHits(products: CatalogProduct[], name: string | null): CatalogProduct[] {
  if (!name) return [];
  const formatted = formatName(name);
  return liveProducts(products).filter((product) => product.status !== "draft" && (formatName(product.name) === formatted || product.aliases.some((alias) => formatName(alias) === formatted)));
}

function aliasHits(products: CatalogProduct[], name: string | null): CatalogProduct[] {
  if (!name) return [];
  const formatted = formatName(name);
  return liveProducts(products).filter((product) => product.aliases.some((alias) => formatName(alias) === formatted));
}

function draftIds(map: Map<string, string[]>, key: string | null): string[] {
  if (!key) return [];
  return distinct(map.get(key) ?? []);
}

function namedDraftHits(ctx: MatchContext, identity: RowIdentity): string[] {
  if (!identity.originalName) return [];
  const formatted = formatName(identity.originalName);
  const compatible = (draftId: string, name: string) => {
    if (ctx.rejectedDrafts.has(draftId) || ctx.conflictedDrafts.has(draftId) || ctx.cancelledDrafts.has(draftId) || formatName(name) !== formatted || !namesCompatible(name, identity.originalName)) return false;
    const evidence = ctx.draftEvidence.get(draftId);
    if (identity.code && evidence?.codes.some((code) => code.sourceName === ctx.sourceName && code.value !== identity.code)) return false;
    if (identity.barcode && evidence?.barcodes.some((barcode) => barcode !== identity.barcode)) return false;
    return true;
  };
  const fromProducts = liveProducts(ctx.products)
    .filter((product) => product.status === "draft" && compatible(product.id, product.name))
    .map((product) => product.id);
  const fromEvidence = [...ctx.draftEvidence.entries()]
    .filter(([draftId, evidence]) => evidence.names.some((name) => compatible(draftId, name)))
    .map(([draftId]) => draftId);
  return distinct([...fromProducts, ...fromEvidence]);
}

function draftHits(ctx: MatchContext, identity: RowIdentity): string[] {
  const labels = [
    identity.code ? draftLabel(ctx.sourceName, `code:${identity.code}`) : null,
    identity.barcode ? draftLabel(ctx.sourceName, `barcode:${identity.barcode}`) : null,
    identity.originalName ? draftLabel(ctx.sourceName, `name:${normalizeName(identity.originalName)}`) : null,
  ].filter((label): label is string => Boolean(label));
  const fromLabels = labels.map((label) => ctx.draftByLabel.get(label)).filter((id): id is string => Boolean(id));
  const fromBarcode = draftIds(ctx.draftByBarcode, identity.barcode);
  const fromCode = identity.code ? draftIds(ctx.draftBySourceCode, `${ctx.sourceName}\n${identity.code}`) : [];
  const fromName = namedDraftHits(ctx, identity);
  return distinct([...fromLabels, ...fromBarcode, ...fromCode, ...fromName]).filter((draftId) => !ctx.cancelledDrafts.has(draftId) && !ctx.conflictedDrafts.has(draftId));
}

function identifierHits(identity: RowIdentity, sourceName: string, byLabel: Map<string, string[]>, byBarcode: Map<string, string[]>, bySourceCode: Map<string, string[]>, names: Map<string, string[]>): string[] {
  const labels = [
    identity.code ? draftLabel(sourceName, `code:${identity.code}`) : null,
    identity.barcode ? draftLabel(sourceName, `barcode:${identity.barcode}`) : null,
    identity.originalName ? draftLabel(sourceName, `name:${normalizeName(identity.originalName)}`) : null,
  ].filter((label): label is string => Boolean(label));
  const fromLabels = labels.flatMap((label) => byLabel.get(label) ?? []);
  const fromBarcode = draftIds(byBarcode, identity.barcode);
  const fromCode = identity.code ? draftIds(bySourceCode, `${sourceName}\n${identity.code}`) : [];
  const fromName = identity.originalName ? draftIds(names, formatName(identity.originalName)) : [];
  return distinct([...fromLabels, ...fromBarcode, ...fromCode, ...fromName]);
}

function conflictedHits(ctx: MatchContext, identity: RowIdentity): string[] {
  return identifierHits(identity, ctx.sourceName, ctx.conflictedByLabel, ctx.conflictedByBarcode, ctx.conflictedBySourceCode, ctx.conflictedNames);
}

function cancelledHits(ctx: MatchContext, identity: RowIdentity): string[] {
  return identifierHits(identity, ctx.sourceName, ctx.cancelledByLabel, ctx.cancelledByBarcode, ctx.cancelledBySourceCode, ctx.cancelledNames);
}

function evidenceConflict(evidence: DraftEvidence | undefined, identity: RowIdentity, unit: string | null): boolean {
  if (!evidence) return false;
  if (identity.barcode && evidence.barcodes.some((barcode) => barcode !== identity.barcode)) return true;
  if (identity.code && evidence.codes.some((code) => code.sourceName === identity.sourceName && code.value !== identity.code)) return true;
  const size = sizeToken(identity.originalName);
  if (identity.originalName && ((size && evidence.sizes.some((item) => item !== size)) || (!size && evidence.sizes.length > 0) || (Boolean(size) && evidence.sizes.length === 0 && evidence.names.length > 0))) return true;
  const pack = packToken(identity.originalName);
  if (identity.originalName && ((pack && evidence.packs.some((item) => item !== pack)) || (!pack && evidence.packs.length > 0) || (Boolean(pack) && evidence.packs.length === 0 && evidence.names.length > 0))) return true;
  const variant = variantKey(identity.originalName);
  if (variant && evidence.variants.some((item) => item !== variant)) return true;
  if (unit && evidence.units.some((item) => item !== unit)) return true;
  if (identity.originalName && evidence.names.some((name) => !namesCompatible(name, identity.originalName))) return true;
  return false;
}

function productConflict(product: CatalogProduct, identity: RowIdentity): boolean {
  if (identity.originalName && !namesCompatible(product.name, identity.originalName)) return true;
  if (identity.barcode && product.barcode && product.barcode !== identity.barcode) return true;
  if (product.packFactor !== null && packToken(identity.originalName) && packToken(identity.originalName) !== `pack:${product.packFactor}` && packToken(identity.originalName) !== "single") {
    return true;
  }
  return false;
}

function aliasConflict(product: CatalogProduct, identity: RowIdentity): boolean {
  if (!identity.originalName) {
    return Boolean(identity.barcode && product.barcode && product.barcode !== identity.barcode);
  }
  const alias = product.aliases.find((item) => formatName(item) === formatName(identity.originalName ?? ""));
  if (alias && !namesCompatible(alias, identity.originalName)) return true;
  if (sizeToken(product.name) && sizeToken(identity.originalName) && sizeToken(product.name) !== sizeToken(identity.originalName)) return true;
  if (packToken(product.name) && packToken(identity.originalName) && packToken(product.name) !== packToken(identity.originalName)) return true;
  if (identity.barcode && product.barcode && product.barcode !== identity.barcode) return true;
  return false;
}

export function decideMatch(ctx: MatchContext, identity: RowIdentity): MatchDecision {
  const key = productKey(identity);
  const txn = transactionKey(identity);
  const shown = displayName(identity);
  const base = {
    productKey: key,
    transactionKey: txn,
    sourceKey: key,
    displayName: shown.name,
    incomplete: shown.incomplete,
  };
  if (!key || !shown.name) {
    return { ...base, matchStatus: "unmatched", productId: null, createDraft: false, note: "insufficient_identity" };
  }

  const maps = mappingHits(ctx, identity);
  const mappedIds = distinct(maps.map((mapping) => mapping.productId));
  const barcodes = barcodeHits(ctx.products, identity.barcode);
  const liveBarcodes = barcodes.filter((product) => product.status !== "archived");
  const archivedBarcodes = barcodes.filter((product) => product.status === "archived");
  const aliases = aliasHits(ctx.products, identity.originalName);
  const drafts = draftHits(ctx, identity);
  const automatic = distinct([
    ...mappedIds,
    ...liveBarcodes.map((product) => product.id),
    ...aliases.map((product) => product.id),
    ...drafts,
  ]);

  if (mappedIds.length > 1) {
    return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "contradictory_mapping" };
  }
  if (liveBarcodes.length > 1) {
    return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "duplicate_barcode" };
  }
  if (automatic.length > 1) {
    return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "contradictory_identity" };
  }
  if (archivedBarcodes.length > 0 && automatic.length === 0) {
    return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "archived_product" };
  }

  if (automatic.length === 1) {
    const candidateId = automatic[0]!;
    if (ctx.conflictedDrafts.has(candidateId)) {
      return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "conflicted_draft" };
    }
    if (ctx.rejectedDrafts.has(candidateId)) {
      return { ...base, matchStatus: "unmatched", productId: null, createDraft: false, note: "rejected_draft" };
    }
    const product = productById(ctx.products, candidateId);
    if (!product || product.status === "archived") {
      return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: product?.status === "archived" ? "archived_product" : "contradictory_identity" };
    }
    const unit = product.packFactor !== null ? String(product.packFactor) : null;
    if (product.status === "draft") {
      if (evidenceConflict(ctx.draftEvidence.get(candidateId), identity, unit) || (identity.originalName && !namesCompatible(product.name, identity.originalName) && Boolean(identity.code || identity.barcode))) {
        return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "contradictory_identity" };
      }
      return { ...base, matchStatus: "draft", productId: candidateId, createDraft: false, note: shown.incomplete ? "incomplete_identifier" : null };
    }
    const mapped = mappedIds.includes(candidateId);
    const aliased = aliases.some((item) => item.id === candidateId);
    if (mapped && (productConflict(product, identity) || (liveBarcodes.length === 1 && liveBarcodes[0]?.id !== candidateId))) {
      return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "contradictory_mapping" };
    }
    if (aliased && aliasConflict(product, identity)) {
      return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "contradictory_identity" };
    }
    if (!mapped && !aliased && productConflict(product, identity)) {
      return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "contradictory_identity" };
    }
    if (mapped || aliased || liveBarcodes.some((item) => item.id === candidateId)) {
      return { ...base, matchStatus: "mapped", productId: candidateId, createDraft: false, note: null };
    }
  }

  const names = nameHits(ctx.products, identity.originalName);
  const agreeing = names.filter((product) => namesCompatible(product.name, identity.originalName) || product.aliases.some((alias) => formatName(alias) === formatName(identity.originalName ?? "")));
  if (agreeing.length > 1) {
    return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "ambiguous_name" };
  }
  if (agreeing.length === 1) {
    const hit = agreeing[0]!;
    if (identity.barcode && hit.barcode && hit.barcode !== identity.barcode) {
      return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "contradictory_identity" };
    }
    if (identity.originalName && !namesCompatible(hit.name, identity.originalName) && !hit.aliases.some((alias) => formatName(alias) === formatName(identity.originalName ?? ""))) {
      return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "contradictory_identity" };
    }
    return { ...base, matchStatus: "suggested", productId: hit.id, createDraft: false, note: "name_suggestion" };
  }
  if (ctx.products.some((product) => product.status === "archived" && identity.originalName && formatName(product.name) === formatName(identity.originalName))) {
    return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "archived_product" };
  }
  if (drafts.some((id) => ctx.rejectedDrafts.has(id))) {
    return { ...base, matchStatus: "unmatched", productId: null, createDraft: false, note: "rejected_draft" };
  }
  if (drafts.length > 1) {
    return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "ambiguous_draft" };
  }
  if (conflictedHits(ctx, identity).length > 0) {
    return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "conflicted_draft" };
  }
  if (cancelledHits(ctx, identity).length > 0) {
    return { ...base, matchStatus: "ambiguous", productId: null, createDraft: false, note: "cancelled_draft" };
  }

  if (!eligibleTypes.has(ctx.importType)) {
    return { ...base, matchStatus: "unmatched", productId: null, createDraft: false, note: null };
  }
  if (!ctx.identityComplete) {
    return { ...base, matchStatus: "unmatched", productId: null, createDraft: false, note: "identity_incomplete" };
  }
  return { ...base, matchStatus: "draft", productId: null, createDraft: true, note: shown.incomplete ? "incomplete_identifier" : null };
}

export function salesFingerprint(rows: Array<{ transactionKey: string | null; productKey: string | null; name: string | null; quantity: string | null; amount: string | null }>): string[] | null {
  if (rows.length === 0 || rows.some((row) => !row.transactionKey)) return null;
  return rows.map((row) => `${row.transactionKey}\n${row.productKey ?? ""}\n${row.name ?? ""}\n${row.quantity ?? ""}\n${row.amount ?? ""}`).sort();
}

export function sameMultiset(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}
