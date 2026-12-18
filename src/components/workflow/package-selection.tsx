"use client";

/**
 * Which package of an order is selected (staff page only). The package tabs, the "+" button, the "Delete package" action and the tracking form all follow the same choice, so switching a
 * tab also switches the form (and the label it loads), and a package that was just added or the one kept after a deletion can be opened from anywhere. Without a provider (the customer's
 * page) the tabs keep their own choice and nothing else changes.
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";

interface Selection {
  selectedId: string | null;
  select: (id: string) => void;
}

const SelectionContext = createContext<Selection | null>(null);

export function PackageSelectionProvider({ initialId = null, children }: { initialId?: string | null; children: ReactNode }) {
  const [selectedId, setSelectedId] = useState<string | null>(initialId);
  const value = useMemo<Selection>(() => ({ selectedId, select: setSelectedId }), [selectedId]);
  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

/** The shared choice, or null outside the staff page. */
export const usePackageSelection = (): Selection | null => useContext(SelectionContext);
