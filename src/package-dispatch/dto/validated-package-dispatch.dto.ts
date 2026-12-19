import { Priority } from "src/common/enums/priority.enum"
import { ShipmentStatusType } from "src/common/enums/shipment-status-type.enum"
import { Consolidated, Subsidiary, Charge, Payment, ShipmentStatus } from "src/entities"

export class ValidatedPackageDispatchDto {
    id?: string;
    trackingNumber: string
    /** JD (pieza DHL, `dhlUniqueId`). Identificador PRINCIPAL para DHL; la guía (AWB) es secundaria. */
    jd?: string
    commitDateTime?: Date
    /** Cuándo nos dieron el paquete (vencimiento: llegó vencido vs se nos venció). */
    receivedAt?: Date | null
    consNumber?: string
    consolidated?: Consolidated
    isHighValue?: boolean
    priority?: Priority
    recipientAddress?: string
    recipientCity?: string
    recipientName?: string
    recipientPhone?: string
    recipientZip?: string
    shipmentType?: string
    subsidiary?: Subsidiary
    status?: ShipmentStatusType
    isCharge?: boolean
    charge?: Charge
    isValid: boolean
    reason?: string
    payment?: Payment
    lastHistory?: ShipmentStatus
}