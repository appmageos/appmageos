const SIDE = 256;

/**
 * Draws the picture at `address` anew as a small square PNG and gives its base64. Nothing else of the file goes with
 * it: no place, no camera, no name.
 */
export async function signInPhoto(address, { doc = document, createImage = () => new Image() } = {}) {
  const image = createImage();
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error("The picture can't be shown"));
    image.src = address;
  });
  // An SVG without a size of its own has none here.
  const width = image.naturalWidth || SIDE, height = image.naturalHeight || SIDE, side = Math.min(width, height);
  const canvas = doc.createElement("canvas");
  canvas.width = canvas.height = SIDE;
  canvas.getContext("2d").drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, SIDE, SIDE);
  const png = canvas.toDataURL("image/png");
  if (!png.startsWith("data:image/png;base64,")) throw new Error("The picture can't be drawn");
  return png.slice("data:image/png;base64,".length);
}
