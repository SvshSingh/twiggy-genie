/** An expected failure, safe to show to users and models. */
export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400, public details?: Record<string, unknown>) { super(message); }
}
