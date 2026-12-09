export function sanitizePdfFilenameStem(title: string): string {
  return title.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_").trim().replace(/[. ]+$/, "");
}

export function uniquePdfFilenames(titles: string[], suffix: string, fallback: string): string[] {
  const used = new Set<string>();
  return titles.map((title) => {
    const stem = sanitizePdfFilenameStem(title) || fallback;
    let name = stem + suffix;
    let number = 2;
    while (used.has(name.normalize("NFC").toLowerCase())) {
      name = `${stem} (${number})${suffix}`;
      number += 1;
    }
    used.add(name.normalize("NFC").toLowerCase());
    return name;
  });
}
