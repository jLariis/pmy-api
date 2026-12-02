import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as XLSX from 'xlsx';

import { Shipment } from 'src/entities/shipment.entity';
import { parseDynamicSheet, normalizeTrackingValue } from 'src/utils/file-upload.utils';
import { ParsedShipmentDto } from 'src/shipments/dto/parsed-shipment.dto';
import {
  CORRECTABLE_FIELDS,
  CorrectableField,
  FieldChange,
  computeFieldChanges,
  missingFieldsOf,
} from './package-correction.util';

export interface CorrectionRow {
  id: string;
  trackingNumber: string;
  recipientName: string;
  recipientAddress: string;
  recipientCity: string;
  recipientZip: string;
  recipientPhone: string;
  status: string;
  missingFields: CorrectableField[];
}

export interface CorrectionChange {
  id: string;
  trackingNumber: string;
  recipientName: string;
  fields: Partial<Record<CorrectableField, FieldChange>>;
}

export interface CorrectionPlan {
  consNumber: string;
  subsidiaryId: string | null;
  totalPackages: number;
  matchedCount: number;
  changedCount: number;
  countsByField: Partial<Record<CorrectableField, number>>;
  changes: CorrectionChange[];
  unmatchedCount: number;
  unmatched: string[];
  overwrite: boolean;
}

/**
 * Corrección de paquetes mal subidos, acotada a un consolidado (`consNumber`).
 * Reutiliza el MISMO reconocedor de columnas de FedEx (`parseDynamicSheet` +
 * `getHeaderIndexMap`) que usa el pegar/subir; aquí no se crean guías, solo se
 * hace match por `trackingNumber` dentro del consolidado y se actualizan las
 * columnas que venían vacías/placeholder.
 */
@Injectable()
export class PackageCorrectionService {
  private readonly logger = new Logger(PackageCorrectionService.name);

  constructor(
    @InjectRepository(Shipment)
    private readonly shipmentRepository: Repository<Shipment>,
  ) {}

  private normCons(c: string): string {
    return (c || '').trim().toUpperCase().replace(/\s+/g, ' ');
  }

  /** Guías activas de un consolidado (match por consNumber normalizado + sucursal). */
  private async fetchShipments(subsidiaryId: string, consNumber: string): Promise<Shipment[]> {
    const norm = this.normCons(consNumber);
    if (!norm) throw new BadRequestException('El número de consolidado (consNumber) es obligatorio.');

    const qb = this.shipmentRepository
      .createQueryBuilder('s')
      .where('TRIM(UPPER(s.consNumber)) = :norm', { norm });

    if (subsidiaryId) qb.andWhere('s.subsidiaryId = :sid', { sid: subsidiaryId });

    return qb.orderBy('s.createdAt', 'DESC').getMany();
  }

  /** Conteo + tabla de paquetes del consolidado, marcando campos faltantes. */
  async getByCons(subsidiaryId: string, consNumber: string): Promise<{
    consNumber: string;
    subsidiaryId: string | null;
    totalPackages: number;
    missingPackages: number;
    rows: CorrectionRow[];
  }> {
    const shipments = await this.fetchShipments(subsidiaryId, consNumber);

    const rows: CorrectionRow[] = shipments.map((s) => ({
      id: s.id,
      trackingNumber: s.trackingNumber,
      recipientName: s.recipientName,
      recipientAddress: s.recipientAddress,
      recipientCity: s.recipientCity,
      recipientZip: s.recipientZip,
      recipientPhone: s.recipientPhone,
      status: s.status,
      missingFields: missingFieldsOf(s),
    }));

    return {
      consNumber: this.normCons(consNumber),
      subsidiaryId: subsidiaryId || null,
      totalPackages: shipments.length,
      missingPackages: rows.filter((r) => r.missingFields.length > 0).length,
      rows,
    };
  }

  private parseWorkbook(file: Express.Multer.File): ParsedShipmentDto[] {
    if (!file?.buffer) throw new BadRequestException('No se recibió el archivo Excel.');
    const workbook = XLSX.read(file.buffer, { type: 'buffer' });
    return parseDynamicSheet(workbook, { fileName: file.originalname });
  }

  /**
   * Construye el plan de corrección: re-parsea el Excel, hace match por guía
   * dentro del consolidado y calcula el diff por campo. Devuelve también las
   * entidades afectadas (para que `apply` persista sin recalcular el mapeo).
   */
  private async buildPlan(
    file: Express.Multer.File,
    subsidiaryId: string,
    consNumber: string,
    overwrite: boolean,
  ): Promise<{ plan: CorrectionPlan; pending: Array<{ shipment: Shipment; fields: Partial<Record<CorrectableField, FieldChange>> }> }> {
    const shipments = await this.fetchShipments(subsidiaryId, consNumber);
    const parsed = this.parseWorkbook(file);

    const parsedByTracking = new Map<string, ParsedShipmentDto>();
    for (const p of parsed) {
      const key = normalizeTrackingValue(p.trackingNumber);
      if (key) parsedByTracking.set(key, p);
    }

    const shipmentKeys = new Set(shipments.map((s) => normalizeTrackingValue(s.trackingNumber)));

    const changes: CorrectionChange[] = [];
    const pending: Array<{ shipment: Shipment; fields: Partial<Record<CorrectableField, FieldChange>> }> = [];
    const countsByField: Partial<Record<CorrectableField, number>> = {};
    let matchedCount = 0;

    for (const s of shipments) {
      const key = normalizeTrackingValue(s.trackingNumber);
      const p = parsedByTracking.get(key);
      if (!p) continue;
      matchedCount++;

      const fields = computeFieldChanges(s, p, overwrite);
      if (Object.keys(fields).length === 0) continue;

      changes.push({ id: s.id, trackingNumber: s.trackingNumber, recipientName: s.recipientName, fields });
      pending.push({ shipment: s, fields });
      for (const f of Object.keys(fields) as CorrectableField[]) {
        countsByField[f] = (countsByField[f] || 0) + 1;
      }
    }

    // Guías del Excel que NO existen en el consolidado: se reportan, no se crean.
    const unmatched = parsed
      .map((p) => normalizeTrackingValue(p.trackingNumber))
      .filter((k) => k && !shipmentKeys.has(k));
    const unmatchedUnique = Array.from(new Set(unmatched));

    const plan: CorrectionPlan = {
      consNumber: this.normCons(consNumber),
      subsidiaryId: subsidiaryId || null,
      totalPackages: shipments.length,
      matchedCount,
      changedCount: changes.length,
      countsByField,
      changes,
      unmatchedCount: unmatchedUnique.length,
      unmatched: unmatchedUnique,
      overwrite,
    };

    return { plan, pending };
  }

  /** Vista previa: calcula el diff SIN persistir. */
  async preview(
    file: Express.Multer.File,
    subsidiaryId: string,
    consNumber: string,
    overwrite: boolean,
  ): Promise<CorrectionPlan> {
    const { plan } = await this.buildPlan(file, subsidiaryId, consNumber, overwrite);
    return plan;
  }

  /** Aplica el diff: actualiza solo las columnas detectadas. Idempotente. */
  async apply(
    file: Express.Multer.File,
    subsidiaryId: string,
    consNumber: string,
    overwrite: boolean,
  ): Promise<{
    consNumber: string;
    updated: number;
    countsByField: Partial<Record<CorrectableField, number>>;
    unmatchedCount: number;
  }> {
    const { plan, pending } = await this.buildPlan(file, subsidiaryId, consNumber, overwrite);

    if (pending.length === 0) {
      this.logger.log(`[correction] cons=${plan.consNumber} sin cambios que aplicar`);
      return { consNumber: plan.consNumber, updated: 0, countsByField: {}, unmatchedCount: plan.unmatchedCount };
    }

    const toSave: Shipment[] = [];
    for (const { shipment, fields } of pending) {
      for (const field of Object.keys(fields) as CorrectableField[]) {
        (shipment as any)[field] = fields[field]!.new;
      }
      toSave.push(shipment);
    }

    await this.shipmentRepository.save(toSave);
    this.logger.log(
      `[correction] cons=${plan.consNumber} suc=${subsidiaryId || '—'} guías=${toSave.length} campos=${JSON.stringify(plan.countsByField)}`,
    );

    return {
      consNumber: plan.consNumber,
      updated: toSave.length,
      countsByField: plan.countsByField,
      unmatchedCount: plan.unmatchedCount,
    };
  }
}
