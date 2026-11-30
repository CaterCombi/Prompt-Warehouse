export interface AssetWithStatus {
  status: string;
  manufacturer: string;
}

export function filterOnHireAssets<T extends AssetWithStatus>(assets: T[]): T[] {
  return assets.filter(
    (asset) =>
      asset.status.trim().toLowerCase() === "on hire" &&
      asset.manufacturer.trim().toLowerCase() !== "catercombi accessory",
  );
}
