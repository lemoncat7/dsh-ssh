export function isRemoteDirectoryName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && value.trim() === value
    && value !== '.' && value !== '..' && !/[/\\\x00-\x1f\x7f]/.test(value)
}
