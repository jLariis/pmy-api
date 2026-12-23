import { BadRequestException } from '@nestjs/common';
import { InventoriesService } from './inventories.service';

/**
 * El front manda `inventoryDate` como texto ISO (JSON). MySQL rechaza ese texto en SQL directo
 * ("Incorrect datetime value … for column 'receivedAt'") y se cancelaba todo el inventario cuando
 * algún paquete no tenía `receivedAt`.
 */
describe('InventoriesService.create · fecha del conteo', () => {
  const setup = () => {
    const pkg = { id: 'p1', trackingNumber: 'T1', status: 'pendiente', subsidiary: { id: 's1' } };
    const queryRunner: any = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      query: jest.fn().mockResolvedValue([]),
      manager: {
        find: jest.fn().mockResolvedValue([pkg]),
        findOneBy: jest.fn().mockResolvedValue({ id: 's1', name: 'Navojoa' }),
        create: jest.fn((_entity: any, data: any) => ({ ...data })),
        save: jest.fn(async (...args: any[]) => (args.length === 1 ? Object.assign(args[0], { id: 'inv1' }) : args[1])),
        update: jest.fn(),
      },
    };
    const svc = Object.create(InventoriesService.prototype) as any;
    svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    svc.dataSource = { createQueryRunner: jest.fn(() => queryRunner) };
    return { svc, queryRunner };
  };
  const dto = (inventoryDate?: any): any => ({
    inventoryDate,
    shipments: ['p1'],
    chargeShipments: [],
    subsidiary: { id: 's1' },
  });
  const ISO = '2026-12-20T19:49:52.180Z';

  it('con fecha en texto ISO, todo el SQL directo recibe un Date', async () => {
    const { svc, queryRunner } = setup();
    const saved = await svc.create(dto(ISO));

    const received = queryRunner.query.mock.calls.find(([sql]: [string]) => sql.includes('SET receivedAt'));
    expect(received[1][0]).toEqual(new Date(ISO));
    const params = queryRunner.query.mock.calls.flatMap(([, p]: [string, any[]]) => p ?? []);
    expect(params).not.toContain(ISO);
    expect(saved.inventoryDate).toEqual(new Date(ISO));
    expect(queryRunner.commitTransaction).toHaveBeenCalled();
  });

  it('sin fecha usa la hora actual', async () => {
    const { svc } = setup();
    expect((await svc.create(dto())).inventoryDate).toBeInstanceOf(Date);
  });

  it('con fecha inválida responde 400 sin abrir la transacción', async () => {
    const { svc } = setup();
    await expect(svc.create(dto('no-es-fecha'))).rejects.toBeInstanceOf(BadRequestException);
    expect(svc.dataSource.createQueryRunner).not.toHaveBeenCalled();
  });
});
