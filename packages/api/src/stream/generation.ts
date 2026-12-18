/** Keep conversation IDs public and use a separate identity for a generation's internal state. */
export function generationKey(streamId: string, generationId?: string): string {
  return generationId == null ? streamId : `${streamId}:${generationId}`;
}

export function streamFromGenerationKey(key: string): string {
  return key.replace(/:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, '');
}
