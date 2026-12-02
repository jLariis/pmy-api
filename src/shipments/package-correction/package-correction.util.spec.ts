import { computeFieldChanges, isMissingValue, missingFieldsOf } from './package-correction.util';

describe('package-correction.util', () => {
  const shipment = {
    recipientName: 'Antonio Lopez',
    recipientAddress: 'Sin Dirección',
    recipientCity: 'Cabo San Lucas',
    recipientZip: 'N/A',
    recipientPhone: 'Sin Teléfono',
  };

  describe('isMissingValue', () => {
    it('trata placeholders y vacíos como faltantes', () => {
      expect(isMissingValue('recipientAddress', 'Sin Dirección')).toBe(true);
      expect(isMissingValue('recipientAddress', 'sin direccion')).toBe(true);
      expect(isMissingValue('recipientZip', 'N/A')).toBe(true);
      expect(isMissingValue('recipientPhone', '')).toBe(true);
      expect(isMissingValue('recipientName', '   ')).toBe(true);
    });

    it('un valor real NO es faltante', () => {
      expect(isMissingValue('recipientAddress', 'Calle Jalisco 15')).toBe(false);
      expect(isMissingValue('recipientZip', '23477')).toBe(false);
    });
  });

  describe('computeFieldChanges (modo seguro, solo faltantes)', () => {
    it('rellena solo las celdas vacías/placeholder', () => {
      const parsed = {
        recipientName: 'Antonio Lopez Diaz',
        recipientAddress: 'Calle Jalisco Mza 6 Lote 15',
        recipientCity: 'Cabo San Lucas',
        recipientZip: '23477',
        recipientPhone: '6241696262',
      };
      const changes = computeFieldChanges(shipment as any, parsed as any, false);

      expect(changes.recipientAddress).toEqual({ old: 'Sin Dirección', new: 'Calle Jalisco Mza 6 Lote 15' });
      expect(changes.recipientZip).toEqual({ old: 'N/A', new: '23477' });
      expect(changes.recipientPhone).toEqual({ old: 'Sin Teléfono', new: '6241696262' });
      // El nombre YA tenía dato y no estamos sobrescribiendo → no cambia.
      expect(changes.recipientName).toBeUndefined();
      // La ciudad ya es igual → no cambia.
      expect(changes.recipientCity).toBeUndefined();
    });

    it('no propone cambio si el valor nuevo también es placeholder/vacío', () => {
      const parsed = { recipientAddress: 'Sin Dirección', recipientZip: '' };
      const changes = computeFieldChanges(shipment as any, parsed as any, false);
      expect(changes.recipientAddress).toBeUndefined();
      expect(changes.recipientZip).toBeUndefined();
    });
  });

  describe('computeFieldChanges (overwrite)', () => {
    it('sobrescribe celdas con datos solo si overwrite=true y el valor difiere', () => {
      const parsed = { recipientName: 'ANTÓNIO  LOPEZ', recipientCity: 'Los Cabos' };

      const safe = computeFieldChanges(shipment as any, parsed as any, false);
      expect(safe.recipientCity).toBeUndefined();

      const over = computeFieldChanges(shipment as any, parsed as any, true);
      // La ciudad difiere → se propone.
      expect(over.recipientCity).toEqual({ old: 'Cabo San Lucas', new: 'Los Cabos' });
      // El nombre solo difiere en mayúsculas/acentos/espacios → se ignora (no-op suave).
      expect(over.recipientName).toBeUndefined();
    });
  });

  describe('missingFieldsOf', () => {
    it('lista los campos faltantes de la guía', () => {
      expect(missingFieldsOf(shipment as any).sort()).toEqual(
        ['recipientAddress', 'recipientPhone', 'recipientZip'].sort(),
      );
    });
  });
});
