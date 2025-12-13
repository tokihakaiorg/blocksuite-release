const statusEl = document.getElementById("status");
const editorHost = document.getElementById("editor");

async function bootstrap() {
  if (!statusEl || !editorHost) {
    return;
  }

  statusEl.textContent =
    "Loading @tokihakai/blocksuite-editor from Verdaccio...";

  try {
    const { EditorContainer } = await import("@tokihakai/blocksuite-editor");
    const editor = new EditorContainer();

    editorHost.append(editor);
    statusEl.textContent = "Editor mounted from the local Verdaccio registry.";
  } catch (error) {
    console.error(error);
    statusEl.textContent =
      "Failed to load the BlockSuite editor. Check your local registry.";
  }
}

bootstrap();
