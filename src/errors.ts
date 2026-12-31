export class UsageError extends Error {
  code = 1;

  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}
