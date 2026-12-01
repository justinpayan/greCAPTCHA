export async function downloadAttachment(response: Response, missingFilenameMessage: string) {
  const encodedFilename = response.headers
    .get("Content-Disposition")
    ?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (!encodedFilename) throw new Error(missingFilenameMessage);

  const filename = decodeURIComponent(encodedFilename);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Let the browser take ownership of the download before releasing the object URL.
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
