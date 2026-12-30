// Capture before spawning the code-server child or running any CLI. Transfer only
// over the supervisor IPC, never through a child process environment or CLI args.
const tokenVariable = "KK_STUDIO_IDE_BRIDGE_DOCUMENTS_TOKEN"
let token = process.env[tokenVariable]
delete process.env[tokenVariable]

export const setStudioDocumentsToken = (value: string | undefined): void => {
  token = value
}

export const getStudioDocumentsToken = (): string | undefined => {
  // The legacy credential is intentionally visible to the bridge extension.
  return token && token !== process.env.KK_STUDIO_IDE_BRIDGE_TOKEN ? token : undefined
}
