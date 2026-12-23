/**
 * Makes a file and saves it when the button is pressed. The page's `#file-status` says that it is being made, and when it
 * can't be: `make` loads the converter, which fails without a network. Presses while one is being made do nothing.
 */
export function offerFile(buttonId: string, name: string, type: string, make: () => Promise<Uint8Array>): void {
  const status = document.getElementById("file-status")!;
  let isMaking = false;
  document.getElementById(buttonId)!.addEventListener("click", async () => {
    if (isMaking) return;
    isMaking = true;
    status.textContent = `Making ${name}…`;
    try {
      saveFile(await make(), type, name);
      status.textContent = "";
    } catch (error) {
      console.error(error);
      status.textContent = `${name} could not be made. Try again.`;
    }
    isMaking = false;
  });
}

/** Hands the browser a file to save. */
export function saveFile(bytes: Uint8Array, type: string, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
