// The font the demo's PDFs are written with. Only a download loads it.
import regularUrl from "@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf?url";
import italicUrl from "@expo-google-fonts/inter/400Regular_Italic/Inter_400Regular_Italic.ttf?url";
import boldUrl from "@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf?url";
import boldItalicUrl from "@expo-google-fonts/inter/700Bold_Italic/Inter_700Bold_Italic.ttf?url";
import type { PdfFonts } from "@molat/pdf";

/** The editor's own font. The fonts every PDF reader has are for Western European text only, and write "Łódź" as "?ód?". */
export async function loadPdfFonts(): Promise<PdfFonts> {
  const load = async (url: string): Promise<Uint8Array> => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`The font at ${url} could not be loaded (${response.status})`);
    return new Uint8Array(await response.arrayBuffer());
  };
  const [regular, bold, italic, boldItalic] = await Promise.all([regularUrl, boldUrl, italicUrl, boldItalicUrl].map(load));
  return { regular: regular!, bold: bold!, italic: italic!, boldItalic: boldItalic! };
}
