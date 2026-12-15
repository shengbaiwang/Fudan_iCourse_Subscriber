const { MarkdownView, Notice, Plugin, TFile } = require("obsidian");
const fs = require("fs/promises");
const path = require("path");
const { randomBytes } = require("crypto");

const TITLE = "导出为 Markdown (.md)…";

function isMarkdown(file) {
  return file instanceof TFile && /^(md|markdown)$/i.test(file.extension);
}

function nativeRemote() {
  try { return require("@electron/remote"); } catch { return null; }
}

async function statOrNull(filename) {
  try {
    return await fs.stat(filename);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

module.exports = class MarkdownExport extends Plugin {
  onload() {
    this.exporting = false;

    this.addCommand({
      id: "export-current-note",
      name: TITLE,
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!isMarkdown(view?.file)) return false;
        if (!checking) void this.exportFile(view.file, view);
        return true;
      },
    });

    // Obsidian uses file-menu for the note's … menu, tab menu and file list.
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file, source, leaf) => {
      if (!isMarkdown(file)) return;
      this.addExportItem(menu, file, leaf?.view);
    }));

    this.registerEvent(this.app.workspace.on("editor-menu", (menu, editor, view) => {
      if (isMarkdown(view?.file)) this.addExportItem(menu, view.file, view);
    }));
  }

  addExportItem(menu, file, view) {
    menu.addItem((item) => item
      .setTitle(TITLE)
      .setIcon("download")
      .setSection("export")
      .onClick(() => this.exportFile(file, view)));
  }

  getOpenView(file, preferred) {
    const matches = (view) => view instanceof MarkdownView && view.file?.path === file.path;
    if (matches(preferred)) return preferred;
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (matches(active)) return active;
    return this.app.workspace.getLeavesOfType("markdown")
      .map((leaf) => leaf.view).find(matches);
  }

  async exportFile(file, preferredView) {
    if (!isMarkdown(file) || this.exporting) return;
    this.exporting = true;
    try {
      const remote = nativeRemote();
      if (!remote?.dialog) {
        const view = this.getOpenView(file, preferredView);
        const blob = new Blob([view ? view.getViewData() : await this.app.vault.read(file)], {type: "text/markdown"});
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = file.name;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        return;
      }
      const { canceled, filePath } = await remote.dialog.showSaveDialog({
        title: "导出为 Markdown",
        buttonLabel: "导出",
        defaultPath: `${file.basename}.md`,
        filters: [{ name: "Markdown 文件", extensions: ["md"] }],
        properties: ["createDirectory", "showOverwriteConfirmation"],
      });
      if (canceled || !filePath) return;
      // Do not silently append an extension after overwrite confirmation.
      if (!/\.md$/i.test(filePath)) {
        new Notice("未导出：请将文件名保存为 .md 后缀。", 6000);
        return;
      }

      const sourcePath = this.app.vault.adapter.getFullPath(file.path);
      const [sourceStat, targetStat] = await Promise.all([
        fs.stat(sourcePath), statOrNull(filePath),
      ]);
      if (path.resolve(sourcePath) === path.resolve(filePath) ||
          (targetStat && sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino)) {
        new Notice("请选择其他位置或文件名，导出会创建笔记的副本。", 6000);
        return;
      }

      // getViewData includes frontmatter and the latest editor contents,
      // including edits not yet flushed by Obsidian's automatic save.
      const view = this.getOpenView(file, preferredView);
      const content = view ? view.getViewData() : await this.app.vault.read(file);
      await this.writeCopy(filePath, content, targetStat);
      new Notice(`已导出：${filePath}`, 6000);
    } catch (error) {
      console.error("Markdown export failed", error);
      new Notice(`导出失败：${error.message || error}。请检查保存位置后重试。`, 8000);
    } finally {
      this.exporting = false;
    }
  }

  async writeCopy(destination, content, existing) {
    // Stage in the destination directory so failures leave an existing file intact.
    const temporary = path.join(path.dirname(destination),
      `.obsidian-export-${randomBytes(12).toString("hex")}.tmp`);
    try {
      await fs.writeFile(temporary, content, {
        encoding: "utf8", flag: "wx", mode: existing ? existing.mode & 0o777 : 0o600,
      });
      if (existing) {
        await fs.rename(temporary, destination);
      } else {
        // Never overwrite a file created after the user closed the save dialog.
        await fs.copyFile(temporary, destination, require("fs").constants.COPYFILE_EXCL);
      }
    } finally {
      await fs.unlink(temporary).catch((error) => {
        if (error.code !== "ENOENT") console.error("Markdown export cleanup failed", error);
      });
    }
  }
};
