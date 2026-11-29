/**
 * A broken rule. The message is written for bots: it names the rule and,
 * where it helps, the allowed values or the missing argument.
 */
export class RuleError extends Error {
  constructor(
    public readonly code:
      | 'invalid'
      | 'not_found'
      | 'forbidden'
      | 'conflict'
      | 'unauthenticated',
    message: string,
  ) {
    super(message);
    this.name = 'RuleError';
  }
}

export const invalid = (msg: string) => new RuleError('invalid', msg);
export const notFound = (msg: string) => new RuleError('not_found', msg);
export const forbidden = (msg: string) => new RuleError('forbidden', msg);
export const conflict = (msg: string) => new RuleError('conflict', msg);
