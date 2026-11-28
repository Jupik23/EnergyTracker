import { File } from 'expo-file-system';

export interface PickedFile {
  name: string;
  bytes: Uint8Array;
}

const MIME = ['text/csv', 'text/comma-separated-values', 'text/plain', 'application/vnd.ms-excel', '*/*'];

/** Opens the system file picker; resolves null when the user cancels. The file never leaves the device. */
export async function pickTextFile(): Promise<PickedFile | null> {
  const picked = await File.pickFileAsync({ mimeTypes: MIME });
  if (picked.canceled) return null;
  return { name: picked.result.name, bytes: await picked.result.bytes() };
}
