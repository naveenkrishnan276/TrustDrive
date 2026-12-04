'use client';

import type { MakeView, ModelView, OfferView, PurchaseOrderView, RoutingView, VehicleView } from '@trust-drive/contracts';
import { formatINR } from '@trust-drive/domain';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Field, Input, Select, StatusBadge } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';

const ROUTE_LABEL: Record<string, string> = {
  direct_purchase: 'Trust Drive buys the car',
  dealer_auction: 'Dealer auction',
  owner_listing: 'Owner lists it',
  trade_listing: 'Trade marketplace',
};
const rupeesToPaise = (v: string) => Math.round(Number(v.replace(/[^\d.]/g, '')) * 100);

/**
 * Lead page, after inspection: vehicle details → valuation → route decision → offers → purchase order.
 * Every rule (eligibility, approvals, four-eyes) is enforced by the API; this only guides staff.
 */
export function PurchasePanel({ caseId, vehicleId, onChanged }: { caseId: string; vehicleId: string; onChanged: () => void }) {
  const { me } = useSession();
  const can = (p: string) => !!me?.permissions.includes(p);
  const [routing, setRouting] = useState<RoutingView | null>(null);
  const [vehicle, setVehicle] = useState<VehicleView | null>(null);
  const [offers, setOffers] = useState<OfferView[]>([]);
  const [po, setPo] = useState<PurchaseOrderView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [r, v, o, p] = await Promise.all([
        api<{ data: RoutingView }>(`/ops/cases/${caseId}/routing`),
        api<{ data: VehicleView }>(`/ops/vehicles/${vehicleId}`),
        api<{ data: OfferView[] }>(`/ops/cases/${caseId}/offers`),
        api<{ data: PurchaseOrderView | null }>(`/ops/cases/${caseId}/purchase-order`),
      ]);
      setRouting(r.data);
      setVehicle(v.data);
      setOffers(o.data);
      setPo(p.data);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [caseId, vehicleId]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (!routing || !vehicle) return null;
  const status = routing.case_status;
  if (!['evaluated', 'awaiting_decision', 'route_active', 'completed'].includes(status)) return null;

  return (
    <div className="space-y-3">
      {error && <Alert>{error}</Alert>}
      <VehicleDetails vehicle={vehicle} editable={can('vehicle.manage') && status !== 'completed'} busy={busy} onSave={(body) => run(() => api(`/ops/vehicles/${vehicleId}`, { method: 'PATCH', json: body }))} />
      <ValuationCard routing={routing} canValue={can('valuation.manage') && (status === 'evaluated' || status === 'awaiting_decision')} busy={busy} onValue={(retail, notes) => run(() => api(`/ops/cases/${caseId}/valuations`, { method: 'POST', json: { retail_estimate_paise: retail, ...(notes ? { notes } : {}) } }))} />
      {routing.evaluation && (
        <RouteCard
          routing={routing}
          canDecide={can('acquisition.route.decide')}
          busy={busy}
          onDecide={(route, reason) => run(() => api(`/ops/cases/${caseId}/route-decisions`, { method: 'POST', json: { case_version: routing.case_version, route, ...(reason ? { reason } : {}) } }))}
          onWithdraw={(reason) => run(() => api(`/ops/cases/${caseId}/route-decisions/withdraw`, { method: 'POST', json: { reason } }))}
        />
      )}
      {(routing.decision?.route === 'owner_listing' || routing.decision?.route === 'trade_listing') && (
        <ListingLauncher caseId={caseId} route={routing.decision.route} active={routing.decision.status === 'active'} canCreate={can('listing.manage')} />
      )}
      <Link href={`/ops/vehicles/${vehicleId}`} className="block text-sm font-semibold text-brand-600">
        Vehicle history →
      </Link>
      {routing.decision?.route === 'dealer_auction' && <AuctionLauncher caseId={caseId} active={routing.decision.status === 'active'} canCreate={can('auction.manage')} />}
      {routing.decision?.route === 'direct_purchase' && (routing.decision.status === 'active' || offers.length > 0) && (
        <OffersCard
          offers={offers}
          maxPurchase={routing.valuation?.max_purchase_paise ?? 0}
          canCreate={can('acquisition.offer.manage') && routing.decision.status === 'active' && !po}
          canApprove={can('acquisition.offer.approve')}
          myId={me?.can_approve_own_work ? '' : (me?.id ?? '')}
          busy={busy}
          onCreate={(amount, hours, conditions) => run(() => api(`/ops/cases/${caseId}/offers`, { method: 'POST', json: { amount_paise: amount, valid_hours: hours, conditions } }))}
          onAction={(o, action) => run(() => api(`/ops/offers/${o.id}/${action}`, { method: 'POST', json: { version: o.version } }))}
        />
      )}
      {po && (
        <Card className="flex items-center justify-between">
          <div>
            <p className="font-semibold">Purchase order {po.po_number}</p>
            <p className="text-sm text-muted">{formatINR(po.agreed_price_paise)} agreed</p>
          </div>
          <div className="flex items-center gap-2">
            <StatusBadge status={po.status} />
            <Link href={`/ops/purchase-orders/${po.id}`} className="text-sm font-semibold text-brand-600">
              Open
            </Link>
          </div>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- vehicle details
function VehicleDetails({ vehicle, editable, busy, onSave }: { vehicle: VehicleView; editable: boolean; busy: boolean; onSave: (b: Record<string, unknown>) => void }) {
  const [makes, setMakes] = useState<MakeView[]>([]);
  const [models, setModels] = useState<ModelView[]>([]);
  const [make, setMake] = useState('');
  const [model, setModel] = useState(vehicle.model_id ?? '');
  const [year, setYear] = useState(vehicle.mfg_year ? String(vehicle.mfg_year) : '');
  const [fuel, setFuel] = useState(vehicle.fuel ?? '');
  const [transmission, setTransmission] = useState(vehicle.transmission ?? '');
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (editing) api<{ data: MakeView[] }>('/public/catalog/makes').then((r) => setMakes(r.data)).catch(() => {});
  }, [editing]);
  useEffect(() => {
    const slug = makes.find((m) => m.id === make)?.slug;
    if (slug) api<{ data: ModelView[] }>(`/public/catalog/makes/${slug}/models`).then((r) => setModels(r.data)).catch(() => {});
  }, [make, makes]);

  const summary = [vehicle.mfg_year, vehicle.make, vehicle.model, vehicle.fuel, vehicle.transmission].filter(Boolean).join(' · ');
  return (
    <Card className="space-y-2">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Vehicle</h2>
        {editable && !editing && (
          <button className="text-sm font-semibold text-brand-600" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
      </div>
      <p className="text-sm">{summary || <span className="text-amber-700">Details missing: add make, model and year before valuing.</span>}</p>
      {editing && (
        <div className="grid grid-cols-2 gap-2">
          <Select value={make} onChange={(e) => setMake(e.target.value)} aria-label="Make">
            <option value="">Make</option>
            {makes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </Select>
          <Select value={model} onChange={(e) => setModel(e.target.value)} aria-label="Model">
            <option value="">Model</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </Select>
          <Input inputMode="numeric" placeholder="Year" value={year} onChange={(e) => setYear(e.target.value.replace(/\D/g, '').slice(0, 4))} aria-label="Manufacturing year" />
          <Select value={fuel} onChange={(e) => setFuel(e.target.value)} aria-label="Fuel">
            <option value="">Fuel</option>
            {['petrol', 'diesel', 'cng', 'electric', 'hybrid'].map((f) => (
              <option key={f}>{f}</option>
            ))}
          </Select>
          <Select value={transmission} onChange={(e) => setTransmission(e.target.value)} aria-label="Transmission">
            <option value="">Transmission</option>
            <option>manual</option>
            <option>automatic</option>
          </Select>
          <Button
            disabled={busy}
            onClick={() => {
              onSave({
                version: vehicle.version,
                ...(model ? { model_id: model } : {}),
                ...(year ? { mfg_year: Number(year) } : {}),
                ...(fuel ? { fuel } : {}),
                ...(transmission ? { transmission } : {}),
              });
              setEditing(false);
            }}
          >
            Save
          </Button>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- valuation
function ValuationCard({ routing, canValue, busy, onValue }: { routing: RoutingView; canValue: boolean; busy: boolean; onValue: (retail: number, notes: string) => void }) {
  const [retail, setRetail] = useState('');
  const [notes, setNotes] = useState('');
  const v = routing.valuation;
  return (
    <Card className="space-y-2">
      <h2 className="font-semibold">Valuation</h2>
      {v ? (
        <dl className="grid grid-cols-2 gap-1 text-sm">
          <dt className="text-muted">Retail price (estimate)</dt>
          <dd>{formatINR(v.retail_estimate_paise)}</dd>
          <dt className="text-muted">Refurbishment</dt>
          <dd>{formatINR(v.refurb_estimate_paise)}</dd>
          <dt className="text-muted">Holding cost</dt>
          <dd>{formatINR(v.holding_cost_paise)}</dd>
          <dt className="text-muted">Target margin</dt>
          <dd>{(v.target_margin_bps / 100).toFixed(1)}%</dd>
          <dt className="font-semibold">Maximum we can pay</dt>
          <dd className="font-semibold text-brand-700">{formatINR(v.max_purchase_paise)}</dd>
          {v.refurb_lines.length > 0 && (
            <dd className="col-span-2 text-xs text-muted">{v.refurb_lines.map((l) => `${l.reason}: ${formatINR(l.paise)}`).join(' · ')}</dd>
          )}
        </dl>
      ) : (
        <p className="text-sm text-muted">Not valued yet.</p>
      )}
      {canValue && (
        <div className="space-y-2">
          <Field label={v ? 'Revalue: retail price (₹)' : 'Expected retail price (₹)'} hint="What this car will sell for after refurbishment, from market comparables">
            <Input inputMode="numeric" value={retail} onChange={(e) => setRetail(e.target.value.replace(/[^\d]/g, ''))} placeholder="700000" />
          </Field>
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes (sources, comparables)" aria-label="Valuation notes" />
          <Button className="w-full" disabled={busy || !retail} onClick={() => onValue(rupeesToPaise(retail), notes)}>
            Save valuation
          </Button>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- routing
function RouteCard({ routing, canDecide, busy, onDecide, onWithdraw }: { routing: RoutingView; canDecide: boolean; busy: boolean; onDecide: (route: string, reason: string) => void; onWithdraw: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  const ev = routing.evaluation!;
  const deciding = routing.case_status === 'awaiting_decision';
  return (
    <Card className="space-y-2">
      <h2 className="font-semibold">Route</h2>
      {routing.decision && (
        <p className="text-sm">
          Decision: <strong>{ROUTE_LABEL[routing.decision.route]}</strong> · <StatusBadge status={routing.decision.status} />
          {routing.decision.overridden && <span className="ml-1 text-xs font-semibold text-amber-700">override</span>}
        </p>
      )}
      <ul className="space-y-2">
        {ev.results.map((r) => (
          <li key={r.route} className={`rounded-xl border p-3 text-sm ${r.eligible ? 'border-brand-200 bg-brand-50' : 'border-line'}`}>
            <div className="flex items-center justify-between">
              <span className="font-medium">
                {ROUTE_LABEL[r.route]}
                {ev.recommended === r.route && <span className="ml-2 rounded-full bg-brand-500 px-2 py-0.5 text-xs text-white">recommended</span>}
              </span>
              <span className={r.eligible ? 'text-brand-700' : 'text-muted'}>{r.eligible ? 'eligible' : 'not eligible'}</span>
            </div>
            {r.margin_bps !== undefined && <p className="text-xs text-muted">Expected margin {(r.margin_bps / 100).toFixed(1)}%</p>}
            {r.failed.length > 0 && <p className="text-xs text-muted">{r.failed.join(' · ')}</p>}
            {r.note && <p className="text-xs text-muted">{r.note}</p>}
          </li>
        ))}
      </ul>
      {canDecide && deciding && (
        <div className="space-y-2">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (required to override an ineligible route)" aria-label="Decision reason" />
          <Button className="w-full" disabled={busy} onClick={() => onDecide('direct_purchase', reason)}>
            Choose: Trust Drive buys the car
          </Button>
          <Button variant="secondary" className="w-full" disabled={busy} onClick={() => onDecide('dealer_auction', reason)}>
            Choose: dealer auction
          </Button>
          <div className="grid grid-cols-2 gap-2">
            <Button variant="secondary" disabled={busy} onClick={() => onDecide('owner_listing', reason)}>
              Owner lists it
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => onDecide('trade_listing', reason)}>
              Trade marketplace
            </Button>
          </div>
        </div>
      )}
      {canDecide && routing.decision?.status === 'active' && (
        <div className="space-y-2">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why end the route? (e.g. seller declined all offers)" aria-label="Withdraw reason" />
          <Button variant="secondary" className="w-full" disabled={busy || reason.trim().length < 3} onClick={() => onWithdraw(reason)}>
            End this route
          </Button>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- offers
function OffersCard({
  offers,
  maxPurchase,
  canCreate,
  canApprove,
  myId,
  busy,
  onCreate,
  onAction,
}: {
  offers: OfferView[];
  maxPurchase: number;
  canCreate: boolean;
  canApprove: boolean;
  myId: string;
  busy: boolean;
  onCreate: (amount: number, hours: number, conditions: string[]) => void;
  onAction: (o: OfferView, action: 'approve' | 'send' | 'withdraw') => void;
}) {
  const [amount, setAmount] = useState(maxPurchase ? String(Math.floor(maxPurchase / 100)) : '');
  const [hours, setHours] = useState('48');
  const live = offers.find((o) => ['draft', 'pending_approval', 'sent'].includes(o.status));
  return (
    <Card className="space-y-2">
      <h2 className="font-semibold">Offers to the seller</h2>
      {offers.length === 0 && <p className="text-sm text-muted">No offers yet.</p>}
      <ul className="space-y-2">
        {offers.map((o) => (
          <li key={o.id} className="rounded-xl bg-canvas p-3 text-sm">
            <div className="flex items-center justify-between">
              <span className="font-semibold">{formatINR(o.amount_paise)}</span>
              <StatusBadge status={o.status} />
            </div>
            <p className="text-xs text-muted">
              {o.offer_number} · valid until {new Date(o.valid_until).toLocaleString('en-IN')}
              {o.seller_counter_paise ? ` · seller asked ${formatINR(o.seller_counter_paise)}` : ''}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              {o.status === 'pending_approval' && canApprove && o.created_by !== myId && (
                <Button disabled={busy} onClick={() => onAction(o, 'approve')}>
                  Approve
                </Button>
              )}
              {o.status === 'pending_approval' && o.created_by === myId && <span className="text-xs text-amber-700">Needs approval from a pricing manager</span>}
              {o.status === 'draft' && (
                <Button disabled={busy} onClick={() => onAction(o, 'send')}>
                  Send to seller
                </Button>
              )}
              {['draft', 'pending_approval', 'sent'].includes(o.status) && (
                <Button variant="secondary" disabled={busy} onClick={() => onAction(o, 'withdraw')}>
                  Withdraw
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {canCreate && !live && (
        <div className="grid grid-cols-[1fr_auto] gap-2">
          <Field label="Offer (₹)" hint={maxPurchase ? `Maximum without approval: ${formatINR(maxPurchase)}` : undefined}>
            <Input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, ''))} />
          </Field>
          <Field label="Valid (hours)">
            <Input inputMode="numeric" value={hours} onChange={(e) => setHours(e.target.value.replace(/\D/g, ''))} size={4} />
          </Field>
          <Button className="col-span-2" disabled={busy || !amount} onClick={() => onCreate(rupeesToPaise(amount), Math.min(168, Math.max(1, Number(hours) || 48)), [])}>
            Create offer
          </Button>
        </div>
      )}
    </Card>
  );
}

/** Routes 3 and 4 on the lead page: create the owner listing or the trade listing for this car. */
function ListingLauncher({ caseId, route, active, canCreate }: { caseId: string; route: 'owner_listing' | 'trade_listing'; active: boolean; canCreate: boolean }) {
  const [price, setPrice] = useState('');
  const [error, setError] = useState<string | null>(null);
  if (!canCreate || !active) return null;
  async function create() {
    setError(null);
    try {
      const r = await api<{ data: { id: string } }>(route === 'owner_listing' ? '/ops/owner-listings' : '/ops/trade-listings', {
        method: 'POST',
        json: { case_id: caseId, price_paise: rupeesToPaise(price) },
      });
      window.location.href = `/ops/listings/${r.data.id}`;
    } catch (err) {
      setError(errorMessage(err));
    }
  }
  return (
    <Card className="space-y-2">
      <h2 className="font-semibold">{route === 'owner_listing' ? 'Owner listing' : 'Trade marketplace listing'}</h2>
      <p className="text-xs text-muted">
        {route === 'owner_listing'
          ? 'Public listing sold by the owner. The seller accepts the listing agreement in their account before it goes live.'
          : 'Fixed price shown only to verified dealers; first dealer to confirm buys it.'}
      </p>
      <Field label={route === 'owner_listing' ? 'Asking price agreed with the seller (₹)' : 'Price for dealers (₹)'}>
        <Input inputMode="numeric" value={price} onChange={(e) => setPrice(e.target.value.replace(/\D/g, ''))} />
      </Field>
      {error && <Alert>{error}</Alert>}
      <Button className="w-full" disabled={!price} onClick={create}>
        Create listing
      </Button>
    </Card>
  );
}

/** Route 2 on the lead page: link to the case's auctions, or create one. */
function AuctionLauncher({ caseId, active, canCreate }: { caseId: string; active: boolean; canCreate: boolean }) {
  const [auctions, setAuctions] = useState<{ id: string; auction_number: string; status: string; case_id: string | null }[] | null>(null);
  const [start, setStart] = useState('');
  const [reserve, setReserve] = useState('');
  const [hours, setHours] = useState('24');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!canCreate) return;
    api<{ data: { id: string; auction_number: string; status: string; case_id: string | null }[] }>('/ops/auctions')
      .then((r) => setAuctions(r.data.filter((a) => a.case_id === caseId)))
      .catch(() => setAuctions([]));
  }, [caseId, canCreate]);
  if (!canCreate || !auctions) return null;
  const open = auctions.find((a) => !['completed', 'no_sale', 'cancelled'].includes(a.status));
  async function create() {
    setError(null);
    try {
      const r = await api<{ data: { id: string } }>('/ops/auctions', {
        method: 'POST',
        json: {
          case_id: caseId,
          start_price_paise: rupeesToPaise(start),
          ...(reserve ? { reserve_price_paise: rupeesToPaise(reserve) } : {}),
          start_at: new Date().toISOString(),
          duration_hours: Number(hours),
        },
      });
      window.location.href = `/ops/auctions/${r.data.id}`;
    } catch (err) {
      setError(errorMessage(err));
    }
  }
  return (
    <Card className="space-y-3">
      <h2 className="font-semibold">Dealer auction</h2>
      {auctions.map((a) => (
        <Link key={a.id} href={`/ops/auctions/${a.id}`} className="flex items-center justify-between text-sm">
          <span className="font-semibold text-brand-600">{a.auction_number}</span>
          <StatusBadge status={a.status} />
        </Link>
      ))}
      {active && !open && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <Field label="Start price (₹)">
              <Input inputMode="numeric" value={start} onChange={(e) => setStart(e.target.value.replace(/\D/g, ''))} />
            </Field>
            <Field label="Hidden reserve (₹)" hint="Optional">
              <Input inputMode="numeric" value={reserve} onChange={(e) => setReserve(e.target.value.replace(/\D/g, ''))} />
            </Field>
          </div>
          <Field label="Bidding hours">
            <Select value={hours} onChange={(e) => setHours(e.target.value)}>
              {['2', '6', '12', '24', '48', '72'].map((h) => (
                <option key={h} value={h}>
                  {h} hours
                </option>
              ))}
            </Select>
          </Field>
          {error && <Alert>{error}</Alert>}
          <Button className="w-full" disabled={!start} onClick={create}>
            Create auction (starts now)
          </Button>
        </div>
      )}
    </Card>
  );
}
