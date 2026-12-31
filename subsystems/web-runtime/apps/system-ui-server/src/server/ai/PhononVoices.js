// English subset of https://huggingface.co/gradium/phonon-voices in the signed bundle.
const group = (accent, gender, names) => names.split(" ").map(name => ({
  id: name.toLowerCase(), name, accent, gender, provider: "local-ai-engine",
}));

export const phononVoices = [
  ...group("american", "female", "Zoey Juniper Everly Harper Hadley Delia"),
  ...group("american", "male", "Easton Micah Trevor Russell Preston Miles"),
  ...group("british", "female", "Maeve Freya Pippa Elodie-Rose Imogen Lottie Bryony"),
  ...group("british", "male", "Alfie Hugh Edwin Spencer Toby Teddy"),
];

export const phononVoice = id => phononVoices.find(v => v.id === id)?.id ?? "zoey";
