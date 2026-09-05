type WritingRunStatusLike = {
  status?: string | null;
  errorMessage?: string | null;
};

const SUPERSEDED_OUTPUT_MESSAGE = "输出产物已被新版替代或封存";

/**
 * Retiring an artifact also retires its producer run. The database keeps that
 * run as failed for audit purposes, but it is not a failure of the current
 * writing stage and must not turn the stage navigation red.
 */
export function isSupersededWritingRun(run?: WritingRunStatusLike | null) {
  return run?.status === "failed" && run.errorMessage?.includes(SUPERSEDED_OUTPUT_MESSAGE) === true;
}
