/**
 * Puts a person's sign-in photo over the initial in `host`. The initial is there first and stays when there is no
 * photo or it can't be shown.
 */
export function showPhoto(host, address, { createImage = () => new Image() } = {}) {
  host.querySelector(".os-person-photo")?.remove();
  if (!/^\/assets\/sign-in-photos\/\d+\?v=\d+$/u.test(String(address || ""))) return;
  const image = createImage();
  image.className = "os-person-photo";
  image.alt = "";
  image.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:50%;";
  image.onerror = () => image.remove();
  host.style.position = "relative";
  image.src = address;
  host.append(image);
}
