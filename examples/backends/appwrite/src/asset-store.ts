// The @molat/backend AssetStore on Appwrite Storage: one bucket, files readable by every member.
import { BackendError, type AssetStore } from "@molat/backend";
import { isSafeLinkUrl } from "@molat/engine";
import { ID, Permission, Role, Storage } from "appwrite";
import { createSession, settingsOf, type AppwriteProject } from "./session.ts";

/** The bucket uploads go to. Set its maximum file size and allowed extensions in Appwrite too. */
export const assetsBucket = "assets";

export function createAppwriteAssetStore(project: AppwriteProject & { readonly maxFileBytes?: number }): AssetStore {
  const settings = settingsOf(project);
  const session = createSession(settings);
  const storage = new Storage(settings.client);
  const maxFileBytes = project.maxFileBytes ?? 10 * 1024 * 1024;
  return {
    async upload(file, { name }) {
      if (file.size > maxFileBytes) throw new BackendError("too-large", `the file is over ${maxFileBytes} bytes`);
      // The name is the user's: keep it short, and Appwrite stores it as data.
      const upload = new File([file], name.slice(0, 255) || "file", { type: file.type });
      const stored = await session.run(() =>
        storage.createFile({ bucketId: assetsBucket, fileId: ID.unique(), file: upload, permissions: [Permission.read(Role.label(settings.memberLabel))] }),
      );
      const url = storage.getFileView({ bucketId: assetsBucket, fileId: stored.$id });
      if (!isSafeLinkUrl(url)) throw new BackendError("invalid", "the Appwrite endpoint doesn't give http(s) file URLs");
      return { url };
    },
  };
}
