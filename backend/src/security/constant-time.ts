import { timingSafeEqual } from "node:crypto";

export function constantTimeEqualAscii(
  left: string,
  right: string,
  expectedLength: number,
): boolean {
  if (!Number.isSafeInteger(expectedLength) || expectedLength < 1) return false;

  const leftSource = Buffer.from(left, "ascii");
  const rightSource = Buffer.from(right, "ascii");
  const leftFixed = Buffer.alloc(expectedLength);
  const rightFixed = Buffer.alloc(expectedLength);
  leftSource.copy(leftFixed, 0, 0, expectedLength);
  rightSource.copy(rightFixed, 0, 0, expectedLength);

  try {
    const validLengths = leftSource.length === expectedLength && rightSource.length === expectedLength;
    return timingSafeEqual(leftFixed, rightFixed) && validLengths;
  } finally {
    leftSource.fill(0);
    rightSource.fill(0);
    leftFixed.fill(0);
    rightFixed.fill(0);
  }
}
