// ====================================================================
// ASKAR SUPERMARKET ERP - ELECTRONIC SCALE SERVICE
// Standard protocol parser for RS232 / USB Serial Weighing Scales
// (CAS, Toledo, Avery Berkel, DIGI protocols)
// ====================================================================

export const ScaleService = {
  /**
   * Parse continuous ASCII weight frame
   * Examples:
   *   "ST,GS,+001.250kg\r\n" -> { stable: true, weight: 1.250, unit: 'kg' }
   *   "US,GS,+000.420kg\r\n" -> { stable: false, weight: 0.420, unit: 'kg' }
   *   "WN001.250\r"          -> { stable: true, weight: 1.250, unit: 'kg' }
   */
  parseWeightFrame: (rawString) => {
    if (!rawString || typeof rawString !== 'string') {
      return { valid: false, weight: 0.0, stable: false, unit: 'kg' };
    }

    const clean = rawString.trim();

    // Protocol 1: "ST,GS,+001.250kg" (Standard Toledo / CAS)
    const toledoMatch = clean.match(/(ST|US),GS,([+-]?\d+\.?\d*)(kg|g)?/i);
    if (toledoMatch) {
      const isStable = toledoMatch[1].toUpperCase() === 'ST';
      let weight = parseFloat(toledoMatch[2]);
      const unit = (toledoMatch[3] || 'kg').toLowerCase();
      if (unit === 'g') weight /= 1000;
      return {
        valid: !isNaN(weight),
        weight: Math.round(weight * 1000) / 1000,
        stable: isStable,
        unit: 'kg'
      };
    }

    // Protocol 2: Generic numeric extractor with polarity
    const genericMatch = clean.match(/([+-]?\d+\.\d{2,3})/);
    if (genericMatch) {
      const weight = parseFloat(genericMatch[1]);
      return {
        valid: !isNaN(weight),
        weight: Math.round(weight * 1000) / 1000,
        stable: !clean.toUpperCase().includes('US'),
        unit: 'kg'
      };
    }

    return { valid: false, weight: 0.0, stable: false, unit: 'kg' };
  }
};
