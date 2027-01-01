export function sampleConcurrentQuotaWrites(
  cachePath: string,
  library: string,
  configDir: string,
  writers?: number,
): Promise<{ samples: string[], during: number }>
