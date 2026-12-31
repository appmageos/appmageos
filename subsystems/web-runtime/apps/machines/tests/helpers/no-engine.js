/**
 * For `availability` of a MachinesService or ComponentManager: an image without a machine engine, so nothing is said about its
 * parts. Without it a test asks the computer it runs on, and one with QEMU but without Arch's modules refuses every VM.
 */
export const NO_ENGINE = Object.freeze({ root: "/no-such-image" });
