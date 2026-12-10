import { bySubsidiary, noticeFor, type DeletedItem } from './package-deletion.notify';

const item = (tn: string, sub: string | null, amount = 0): DeletedItem => ({
  trackingNumber: tn,
  subsidiaryId: sub,
  subsidiaryName: sub ? `Suc ${sub}` : null,
  annulledAmount: amount,
});

describe('noticeFor', () => {
  it('nombra las guías, el ingreso anulado y el motivo', () => {
    const n = noticeFor([item('879672653115', 'a', 122), item('385117013495', 'b')], 'Admin Principal', 'Guía duplicada');
    expect(n.title).toBe('Se eliminaron 2 registros');
    expect(n.body).toBe('Admin Principal eliminó 879672653115, 385117013495 · ingreso $122.00 anulado · Motivo: Guía duplicada');
  });

  it('en singular y sin ingreso no menciona el ingreso', () => {
    const n = noticeFor([item('385117013495', 'b')], 'Ana', 'Se subió por error');
    expect(n.title).toBe('Se eliminaron 1 registro');
    expect(n.body).toBe('Ana eliminó 385117013495 · Motivo: Se subió por error');
  });

  it('resume con "y N más" cuando son muchas', () => {
    const items = Array.from({ length: 8 }, (_, i) => item(`10000000000${i}`, 'a'));
    expect(noticeFor(items, 'Ana', 'Guía duplicada').body).toContain('100000000004 y 3 más');
  });
});

describe('bySubsidiary', () => {
  it('agrupa por sucursal y deja fuera las que no tienen', () => {
    const groups = bySubsidiary([item('1', 'a'), item('2', 'b'), item('3', 'a'), item('4', null)]);
    expect(groups).toEqual([
      { subsidiaryId: 'a', items: [item('1', 'a'), item('3', 'a')] },
      { subsidiaryId: 'b', items: [item('2', 'b')] },
    ]);
  });
});
