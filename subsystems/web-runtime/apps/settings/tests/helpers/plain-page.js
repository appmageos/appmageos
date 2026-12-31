// A Settings page with one value, for tests of the frame. Its controls are what it writes into its element. The test's shell says with
// `readsFirst` (or the test with `reads`) that a drawing reads first, and `late()` holds that read's answer back.
export default class PlainPage {
  static id = "next";

  async render(shell, container) {
    this.shell = shell;
    if (shell.readsFirst || this.reads) {
      const read = shell.rpc("OSConfigurationRpc.getSettings", { name: shell.activeTab });
      shell.reading += 1;
      shell.settings = await read;
      await shell.late();
      shell.settings.size += 0.5;
    }
    container.innerHTML = `controls ${JSON.stringify({ size: shell.settings.size })}`;
  }

  async bindEvents() {}

  async save(shell) {
    shell.settings = { ...shell.settings, size: shell.pageSize() };
    return shell.rpc("OSConfigurationRpc.saveSettings", { name: shell.activeTab, settings: shell.settings });
  }
}
