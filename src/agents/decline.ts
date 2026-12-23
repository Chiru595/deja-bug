// Keep model prose out of ledger receipts: a refusal can quote the rejected task.
export class ModelDeclined extends Error {
  constructor(reason = 'Model explicitly declined the task.') {
    super(reason);
    this.name = 'ModelDeclined';
  }
}

export function isDeclineText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return /^(?:DECLINED\s*:|(?:sorry[,!.]?\s+|i(?:'m| am) sorry[,!.]?\s+)?(?:but\s+)?i\s+(?:can(?:not|['’]t)|won['’]t|(?:am|['’]m) unable to)\s+(?:assist|help|comply|fulfill|perform|write|do|continue|proceed)\b)/i.test(value.trim());
}
