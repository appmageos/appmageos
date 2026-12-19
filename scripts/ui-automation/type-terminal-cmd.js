const input = document.querySelector('.machines-terminal-container input, input.machines-search-input, input[placeholder*="Type command"]');
if (input) {
  input.value = "cat /etc/os-release";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
  return { executed: true, value: input.value };
}
return { executed: false };
