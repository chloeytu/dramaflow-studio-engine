export const AUTO_EDIT_RIGHTS_TERMS = ["perpetual", "expires", "platform_current", "unknown"] as const;

export const AUTO_EDIT_LIBRARY_PROVIDERS = ["jianying"] as const;
export const AUTO_EDIT_LIBRARY_LICENSE_SCOPES = ["jianying_douyin", "all_channels"] as const;
export const AUTO_EDIT_LIBRARY_TERRITORIES = ["CN_mainland"] as const;

export type AutoEditLibraryProvider = (typeof AUTO_EDIT_LIBRARY_PROVIDERS)[number];
export type AutoEditLibraryLicenseScope = (typeof AUTO_EDIT_LIBRARY_LICENSE_SCOPES)[number];
export type AutoEditLibraryTerritory = (typeof AUTO_EDIT_LIBRARY_TERRITORIES)[number];

export type AutoEditRightsTerm = (typeof AUTO_EDIT_RIGHTS_TERMS)[number];
export type AutoEditRightsTermIssue =
  | "term_unknown"
  | "expiry_missing"
  | "expiry_conflicts_with_perpetual"
  | "expiry_conflicts_with_platform_current"
  | "expired";

export type AutoEditPlatformLibraryRightsIssue =
  | "platform_current_requires_platform_library"
  | "platform_library_requires_platform_current"
  | "library_provider_missing"
  | "library_provider_unsupported"
  | "library_asset_id_missing"
  | "library_asset_name_missing"
  | "library_commercial_mark_missing"
  | "library_scope_missing"
  | "library_scope_unsupported"
  | "library_capture_missing"
  | "library_capture_invalid"
  | "library_capture_future"
  | "library_capture_stale"
  | "library_territory_missing"
  | "library_territory_unsupported"
  | "library_availability_unconfirmed"
  | "library_scope_denies_platform";

export interface AutoEditPlatformLibraryRightsInput {
  rightsStatus: string;
  rightsTerm: AutoEditRightsTerm;
  provider?: string | null;
  assetId?: string | null;
  assetName?: string | null;
  commercialUseMarked?: boolean | null;
  licenseScope?: string | null;
  capturedAt?: string | null;
  territory?: string | null;
  available?: boolean | null;
  selectedPlatform: string;
}

export const AUTO_EDIT_LIBRARY_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function normalizeAutoEditRightsExpiry(
  term: AutoEditRightsTerm,
  rawValue: string | null | undefined,
) {
  if (term !== "expires") return null;
  const value = String(rawValue ?? "").trim();
  if (!value) throw new Error("选择“有截止时间”时必须填写授权到期时间");
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error("授权到期时间格式无效");
  return parsed.toISOString();
}

export function evaluateAutoEditRightsTerm(
  term: AutoEditRightsTerm,
  expiresAt: string | null | undefined,
  nowMs = Date.now(),
): AutoEditRightsTermIssue[] {
  const issues: AutoEditRightsTermIssue[] = [];
  if (term === "unknown") issues.push("term_unknown");
  if (term === "expires" && !expiresAt) issues.push("expiry_missing");
  if (term === "perpetual" && expiresAt) issues.push("expiry_conflicts_with_perpetual");
  if (term === "platform_current" && expiresAt) issues.push("expiry_conflicts_with_platform_current");
  if (term === "expires" && expiresAt && Date.parse(expiresAt) <= nowMs) issues.push("expired");
  return issues;
}

export function evaluateAutoEditPlatformLibraryRights(
  input: AutoEditPlatformLibraryRightsInput,
  nowMs = Date.now(),
  maxAgeMs = AUTO_EDIT_LIBRARY_EVIDENCE_MAX_AGE_MS,
): AutoEditPlatformLibraryRightsIssue[] {
  const issues: AutoEditPlatformLibraryRightsIssue[] = [];
  const isPlatformLibrary = input.rightsStatus === "platform_library";
  if (!isPlatformLibrary) {
    if (input.rightsTerm === "platform_current") issues.push("platform_current_requires_platform_library");
    return issues;
  }
  if (input.rightsTerm !== "platform_current") issues.push("platform_library_requires_platform_current");
  if (!input.provider) issues.push("library_provider_missing");
  else if (!AUTO_EDIT_LIBRARY_PROVIDERS.includes(input.provider as AutoEditLibraryProvider)) {
    issues.push("library_provider_unsupported");
  }
  if (!String(input.assetId ?? "").trim()) issues.push("library_asset_id_missing");
  if (!String(input.assetName ?? "").trim()) issues.push("library_asset_name_missing");
  if (input.commercialUseMarked !== true) issues.push("library_commercial_mark_missing");
  if (!input.licenseScope) issues.push("library_scope_missing");
  else if (!AUTO_EDIT_LIBRARY_LICENSE_SCOPES.includes(input.licenseScope as AutoEditLibraryLicenseScope)) {
    issues.push("library_scope_unsupported");
  }
  if (!input.territory) issues.push("library_territory_missing");
  else if (!AUTO_EDIT_LIBRARY_TERRITORIES.includes(input.territory as AutoEditLibraryTerritory)) {
    issues.push("library_territory_unsupported");
  }
  if (input.available !== true) issues.push("library_availability_unconfirmed");
  if (!input.capturedAt) {
    issues.push("library_capture_missing");
  } else {
    const capturedAtMs = Date.parse(input.capturedAt);
    if (!Number.isFinite(capturedAtMs)) issues.push("library_capture_invalid");
    else if (capturedAtMs > nowMs + 5 * 60 * 1000) issues.push("library_capture_future");
    else if (nowMs - capturedAtMs > maxAgeMs) issues.push("library_capture_stale");
  }
  if (input.licenseScope === "jianying_douyin" && input.selectedPlatform !== "douyin") {
    issues.push("library_scope_denies_platform");
  }
  return issues;
}

export function describeAutoEditRightsTermIssue(issue: AutoEditRightsTermIssue, expiresAt?: string | null) {
  if (issue === "term_unknown") return "授权期限未确认";
  if (issue === "expiry_missing") return "已声明有截止时间但未填写授权到期时间";
  if (issue === "expiry_conflicts_with_perpetual") return "同时声明永久授权和到期时间";
  if (issue === "expiry_conflicts_with_platform_current") return "剪映当前商用标记不能同时填写固定到期时间";
  return `授权已过期：${String(expiresAt ?? "未填写")}`;
}

export function describeAutoEditPlatformLibraryRightsIssue(issue: AutoEditPlatformLibraryRightsIssue) {
  const descriptions: Record<AutoEditPlatformLibraryRightsIssue, string> = {
    platform_current_requires_platform_library: "只有平台曲库素材可以使用“平台当前商用标记”期限",
    platform_library_requires_platform_current: "剪映平台曲库必须使用“平台当前商用标记”期限并在发布前复核",
    library_provider_missing: "平台曲库缺少来源平台",
    library_provider_unsupported: "平台曲库来源不是当前支持的剪映曲库",
    library_asset_id_missing: "剪映曲库缺少具体素材 ID",
    library_asset_name_missing: "剪映曲库缺少可与截图 OCR 绑定的素材名称",
    library_commercial_mark_missing: "剪映曲库素材未确认看到明确的商业可用标记",
    library_scope_missing: "剪映曲库缺少商用授权范围",
    library_scope_unsupported: "剪映曲库商用授权范围无效",
    library_capture_missing: "剪映曲库缺少商用状态取证时间",
    library_capture_invalid: "剪映曲库商用状态取证时间无效",
    library_capture_future: "剪映曲库商用状态取证时间位于未来",
    library_capture_stale: "剪映曲库商用状态证据已超过 24 小时，发布前必须重新确认",
    library_territory_missing: "剪映曲库缺少授权地域",
    library_territory_unsupported: "剪映曲库当前自动流程仅支持中国大陆授权地域",
    library_availability_unconfirmed: "剪映曲库素材当前可用状态未确认或已下架",
    library_scope_denies_platform: "该剪映商用素材仅限剪映/抖音，不能用于当前发布平台",
  };
  return descriptions[issue];
}
