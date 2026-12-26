/** CONTRACTS §26.1–§26.3: uncaught errors of the app, each with the responses that explain it. */
export { createAppErrorService, type AppErrorDeps, type AppErrorService } from './service';
export { hidePathKeys, hideQuotedText } from './message';
export type { AppError, AppErrorOccurrence, ErrorEvidence, ErrorLink } from './types';
