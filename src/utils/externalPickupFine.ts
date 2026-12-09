/** Counts the weekly charges, retaining the old seven-day rule for existing rows. */
export const countExternalPickupFines = (elapsedDays: number, firstAfterDays?: number) => {
  const firstDay = firstAfterDays === 14 ? 14 : 7;
  return elapsedDays < firstDay ? 0 : 1 + Math.floor((elapsedDays - firstDay) / 7);
};
