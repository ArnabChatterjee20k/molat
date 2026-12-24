export interface MadeFile {
  readonly file: Blob;
  /** What the file lacks, to say after "Downloaded …."; "" when nothing. */
  readonly note: string;
}

/** Makes the file and saves it when the button is pressed. */
export function offerFile(buttonId: string, name: string, make: () => Promise<MadeFile>): void {
  document.getElementById(buttonId)!.addEventListener("click", () => makeFile(name, make));
}

let isMaking = false;

/**
 * Makes a file and saves it. The page's `#file-status` says that it is being made, what it lacks, and when it can't be made: `make` loads
 * the converter, which fails without a network. Does nothing while another one is being made.
 */
export async function makeFile(name: string, make: () => Promise<MadeFile>): Promise<void> {
  if (isMaking) return;
  isMaking = true;
  const status = document.getElementById("file-status")!;
  status.textContent = `Making ${name}…`;
  try {
    const { file, note } = await make();
    saveFile(file, name);
    status.textContent = note && `Downloaded ${name}.${note}`;
  } catch (error) {
    console.error(error);
    status.textContent = `${name} could not be made. Try again.`;
  }
  isMaking = false;
}

/** Hands the browser a file to save. */
function saveFile(file: Blob, name: string): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
