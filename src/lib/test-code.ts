/** Printed identifier for a report-specific test, independent of its title or filename. */
export function testCode(questionSetId: string) {
  return questionSetId.replaceAll("-", "").slice(0, 16).toUpperCase().match(/.{1,4}/g)?.join("-") ?? "";
}
