export interface PickedFile {
  name: string;
  bytes: Uint8Array;
}

/** Opens the browser file picker; resolves null when the user cancels. The file is read locally, never uploaded. */
export function pickTextFile(): Promise<PickedFile | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv,.txt,text/csv,text/plain';
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      file.arrayBuffer().then((buf) => resolve({ name: file.name, bytes: new Uint8Array(buf) }), reject);
    };
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}
