import { useEffect, useState } from 'react';
import {
  DEFAULT_STORE_BRAND,
  DEFAULT_STORE_ID,
  fetchStoreBrandConfig,
  getActiveStoreId
} from './apiConfig';

/**
 * Resolves white-label store branding for the current ?store= session.
 * Returns Store #1 Layali defaults synchronously with zero extra network call when default.
 */
export function useStoreBrand() {
  const storeId = getActiveStoreId();
  const isFlagship = !storeId || storeId === DEFAULT_STORE_ID;
  const [brand, setBrand] = useState(DEFAULT_STORE_BRAND);

  useEffect(() => {
    let mounted = true;
    if (isFlagship) {
      setBrand(DEFAULT_STORE_BRAND);
      return () => {
        mounted = false;
      };
    }
    fetchStoreBrandConfig(storeId).then((resolved) => {
      if (mounted && resolved) setBrand(resolved);
    });
    return () => {
      mounted = false;
    };
  }, [storeId, isFlagship]);

  return { storeId, isFlagship, brand };
}
