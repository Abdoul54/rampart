"use client";

import { useMemo } from "react";
import { encode } from "uqr";

/**
 * QR code drawn locally (uqr): the TOTP secret never leaves the browser for a
 * QR service. Dark on light with a quiet zone, which every authenticator reads.
 */
export function QrCode({ value, size = 176 }: { value: string; size?: number }) {
  const { path, modules } = useMemo(() => {
    const qr = encode(value, { ecc: "M", border: 2 });
    let d = "";
    qr.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { path: d, modules: qr.size };
  }, [value]);
  return (
    <svg
      role="img"
      aria-label="QR code for your authenticator app"
      width={size}
      height={size}
      viewBox={`0 0 ${modules} ${modules}`}
      shapeRendering="crispEdges"
      className="rounded-md"
    >
      <rect width={modules} height={modules} fill="#E4E5E8" />
      <path d={path} fill="#08090A" />
    </svg>
  );
}
