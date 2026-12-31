const SIDE = 256;

/** The middle square of a picture file in the person's home, as a small JPEG a contact can keep. */
export async function pictureOfFile(path) {
  const image = new Image();
  image.src = `/api/files/stream?path=${encodeURIComponent(path)}`;
  await image.decode();
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  if (!side) throw new Error("The picture has no size");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = Math.min(SIDE, side);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";   // JPEG has no transparency
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.85);
}
