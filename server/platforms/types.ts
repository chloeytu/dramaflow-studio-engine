import type {
  GenerationTask,
  Platform,
  PlatformAccountId,
  PlatformSession,
  SubmissionAuditResult,
} from "../../shared/types.js";

export interface SubmitResult {
  remoteId: string;
  remoteUrl: string;
}

export interface PollResult {
  state: "generating" | "ready" | "failed" | "blocked";
  errorCode?: string;
  message?: string;
  retryable?: boolean;
}

export interface UiInspection {
  url: string;
  title: string;
  text: string;
  controls: Array<{
    tag: string;
    text: string;
    ariaLabel: string;
    placeholder: string;
    role: string;
    type: string;
    href: string;
    testId: string;
    className: string;
    disabled: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
    html: string;
  }>;
  screenshotPath: string;
}

export interface PlatformAdapter {
  readonly platform: Platform;
  openLogin(
    projectId?: string,
    accountId?: PlatformAccountId,
  ): Promise<void>;
  inspectCapacity(
    localActive: number,
    projectId?: string,
    accountId?: PlatformAccountId,
  ): Promise<PlatformSession>;
  auditSubmission(task: GenerationTask): Promise<SubmissionAuditResult>;
  submit(task: GenerationTask): Promise<SubmitResult>;
  reconcile?(task: GenerationTask): Promise<SubmitResult | null>;
  retryGeneration?(task: GenerationTask): Promise<boolean>;
  poll(task: GenerationTask): Promise<PollResult>;
  download(task: GenerationTask, targetPath: string): Promise<void>;
  captureFailure(task: GenerationTask, path: string): Promise<void>;
  inspectUi?(
    projectId?: string,
    view?: string,
    accountId?: PlatformAccountId,
  ): Promise<UiInspection>;
  syncAssetLibrary?(task: GenerationTask): Promise<{
    reused: string[];
    uploaded: string[];
    assets: Array<{
      entityName: string;
      assetName: string;
      kind: GenerationTask["assets"][number]["kind"];
      action: "reused" | "uploaded";
    }>;
  }>;
  prepareSubmission?(task: GenerationTask): Promise<{
    url: string;
    assetLabels: string[];
    tokenCount: number;
    audioCharacterLabels?: string[];
    imageReferenceLabels?: string[];
    assetLibraryReused?: string[];
    assetLibraryUploaded?: string[];
    audit?: SubmissionAuditResult;
  }>;
  createCanvas?(title: string): Promise<{
    request_id?: string;
    state?: string;
    project_id?: string;
    thread_id?: string;
    run_id?: string;
    canvas_asset_id?: string;
    overview_pippit_asset_id?: string;
    web_url?: string;
    warning?: string;
  }>;
}

export class PlatformError extends Error {
  constructor(
    readonly code:
      | "LOGIN_REQUIRED"
      | "CAPTCHA"
      | "QUOTA"
      | "REJECTED"
      | "PARAMETER"
      | "SITE_CHANGED"
      | "NETWORK"
      | "UNKNOWN_SUBMISSION",
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "PlatformError";
  }
}
