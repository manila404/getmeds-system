import React, { useState, useRef, useEffect } from 'react';
import { useFormDraft } from '../../hooks/useFormDraft';
import DraftBanner from '../ui/DraftBanner';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import client from '../../api/client';
import Modal from '../ui/Modal';
import ProductAutocomplete from './ProductAutocomplete';
import CustomerAutocomplete from './CustomerAutocomplete';
import MedrepAccountCombo from './MedrepAccountCombo';
import ZohoSalespersonCombo from './ZohoSalespersonCombo';
import {
  Trash2,
  ShoppingCart,
  CheckCircle,
  AlertCircle,
  ArrowLeft,
  Sparkles,
  Package,
  ClipboardList,
  FileText,
  Paperclip,
  Loader2,
  X,
  CalendarDays,
  UserRound,
  FlaskConical,
  Building2,
  ShieldCheck
} from 'lucide-react';
import { useDebug } from '../../context/DebugContext';
import { useAuth } from '../../hooks/useAuth';

import { useProducts, useCustomers } from '../../hooks/useOrderData';
import { fetchCustomerZohoAddress, fetchCustomers } from '../../api/queries';
import { ATTACHMENT_TYPES } from '../../constants/attachmentTypes';
import { attachmentName, orderRef, withName, numberDuplicates, TYPE_NAME, cleanFileBase } from '../../utils/attachmentNames';
import { ORDER_SOURCES } from '../../constants/orderSources';
import { divisionForSalesperson, salespersonForDivision } from '../../constants/divisions';
import { PAYMENT_TERMS_SUGGESTIONS, paymentTermsProofHint, isPaidTerms } from '../../constants/paymentTerms';
import { useStockAnnouncements, StockAnnouncementLine } from '../stock/StockAnnouncements';
import StockWarningModal from './StockWarningModal';
import { usePasteImage } from '../../hooks/usePasteImage';
import { TAX_OPTIONS, getTaxOption, inferTaxOption, lineTaxLabel, computeLineAmounts } from '../../utils/orderLines';
import ScanToFill from '../ui/ScanToFill';

// Aug 30, 2026: "Create New Order" form redesign. Replaces the old
// paper/spreadsheet-styled "Order Intake Details" block (label-left rows,
// alternating green/white bars, a live-ticking Timestamp header) with a
// cleaner, card-based layout, and swaps the old free-form intake fields
// (Courier, Hospital, Patient, MOP, "Pls Give") for a set that lines up
// with an actual Zoho Inventory Sales Order — see
// getmeds-backend/ZOHO_SALES_ORDER_FIELD_MAPPING.md for exactly which
// field here is meant to land on which Zoho field once the real Zoho push
// (deliberately NOT done yet — see that doc) is wired up.
//
// Delivery Address / Receiver Name / Contact No. are kept (not in the
// field list this was redesigned from) because Dispatch still depends on
// delivery_address being present to actually ship an order — dropping it
// would strand every credit order with nowhere to deliver to.

// Source options — exactly the dropdown Zoho shows on its own Sales Order
// "Source" field, which is mandatory and accepts only its own options.
//
// Sep 15, 2026: now Zoho's full list of 12, shared with the order page (see
// constants/orderSources.js). The assistance-programme sources are Zoho's own
// PCSO / IAPF / DSWD / Office of the President — this list used to offer
// "PAP-DSWD", which is not a Zoho option. One field, one set of answers, for
// every customer category.
const SOURCE_OPTIONS = ORDER_SOURCES;

/**
 * Sep 9, 2026: which customer categories put the form into its hospital
 * variant — Doctor Name and GL Number required, a receiver type to pick, and
 * four specific attachments before it will submit.
 *
 * Driven by `customers.category`, the local classification tag set from the
 * Clients Directory. A customer with no category behaves as an ordinary one;
 * that is the right default, since an untagged customer is far more likely to
 * be a plain client than a hospital nobody has classified yet.
 */
const HOSPITAL_CATEGORIES = ['hospital'];

// Sep 29, 2026: channels where a prescription is expected. Split into two
// tiers so the form can show a softer hint for HOS (sometimes) vs a required
// field for the other four (always). These mirror the backend's PHARMACY_CHANNELS.
const RX_REQUIRED_CHANNELS = ['URO', 'STC', 'B&B', 'B2C'];
const RX_SOMETIMES_CHANNELS = ['HOS'];

/**
 * The attachments a hospital order cannot be submitted without.
 *
 * The list is the requirement itself, so the checklist on screen and the
 * submit gate can never disagree — they both read this.
 */
const HOSPITAL_REQUIRED_ATTACHMENTS = [
  { value: 'gl',            label: 'Guarantee Letter (GL)' },
  { value: 'prescription',  label: 'Prescription' },
  { value: 'payment_proof', label: 'Proof of Payment' },
  { value: 'id',            label: 'Valid ID' },
];

const RECEIVER_TYPES = [
  { value: 'patient',        label: 'Patient' },
  { value: 'representative', label: 'Representative' },
];

// Exactly the two legal entities orders may be invoiced under — enforced
// here AND server-side (orders.controller.js create()).
const INVOICING_FROM_OPTIONS = ['2mg Incorporated', 'Getmeds Philippines Inc.'];

// Sep 5, 2026 (3): mirrors auth.controller.js's / orders.controller.js's
// SUB_DIVISIONS_BY_DIVISION exactly — see auth.controller.js's comment for
// why only these four Divisions have a fixed list. Division itself stays
// read-only here (it drives Salesperson and is not editable per order — see
// myDivision below); Sub-division is the one field of the three that can be
// typed/picked per order, keyed off whichever Division the ordering
// MedRep's account actually has.
const SUB_DIVISIONS_BY_DIVISION = {
  'B&B': ['CEBU', 'DAVAO', 'E. RODRIGUEZ', 'EAST AVE', 'NCL', 'SOUTH LUZON', 'TAFT'],
  HOS: [
    'GENSAN',
    'PALAWAN',
    'BAGUIO',
    'BICOL',
    'CABANATUAN',
    'CAMANAVA',
    'CAVITE',
    'CDO',
    'COMMONWEALTH',
    'DAVAO NORTH',
    'DAVAO SOUTH',
    'ILOILO',
    'LAGUNA',
    'LAS PINAS',
    'MANILA VACANT',
    'MARIKINA',
    'NORTH CEBU',
    'PAMPANGA',
    'PARANAQUE',
    'PASAY',
    'QUEZON PROVINCE',
    'SOUTH CEBU',
    'TUGUEGARAO',
    'ZAMBOANGA',
  ],
  STC: ['CEBU', 'COMMONWEALTH', 'DAVAO', 'KALAW', 'NCL', 'SOUTH LUZON', 'TMC ORTIGAS'],
  URO: ['CEBU', 'COMMONWEALTH', 'DAVAO', 'KALAW', 'NCL', 'SOUTH LUZON', 'TMC ORTIGAS'],
};

// Sep 5, 2026 (4): mirrors auth.controller.js's / orders.controller.js's
// DIVISIONS exactly. Only used for Management's manual Division override
// below (myDivision/divisionOverride) — a MedRep never sees this list,
// their Division stays a read-only mirror of their own account.
// Sep 9, 2026: '2MG Incorporated', 'Office of the President', 'PCSO', 'DSWD'
// and 'GrabMart' removed at the user's request. Verified against the live
// database first: no user and no order carried any of the five, so nothing
// existing is stranded on a value this list no longer accepts.
//
// That check matters because `division` has no CHECK constraint — the column
// keeps whatever was written to it, and validation happens only on the way in
// (auth.controller.js at sign-up/profile, orders.controller.js at create and
// at PATCH /:id/details). A row already holding a removed value would keep
// working everywhere except the next save, which would then refuse it with
// "division must be one of ..." for a value the account already has.
// Sep 10, 2026: 'TeleSales', 'MD Telesales' and 'PS' added.
//
// Not new business units — they were already in use in Zoho and always had
// been. Found while auditing the 171 distinct Salesperson strings on the
// 60,817 imported Sales Orders: 'TeleSales | ...' accounts for 1,041 of them,
// 'MD Telesales l ...' for 26 and 'PS | ...' for 6. Reps in those divisions
// could sign up under no Division at all, or under a wrong one, which would
// then be the Division their orders carried to Zoho.
//
// Ordered after the ten that were already here rather than alphabetically, so
// the diff reads as "three added" rather than a reshuffle.
const DIVISIONS = [
  'B&B',
  'B2B',
  'B2C',
  'BID',
  'CLIDP',
  'HOS',
  'MSA',
  'STC',
  'TeleSales Anesthesia',
  'URO',
  'TeleSales',
  'MD Telesales',
  'PS',
  // Oct 30, 2026: Modern Trade. Zoho's Division field is free text; Nicka's MT | 1 orders went as CLIDP.
  'MT',
];

// Oct 2, 2026: what Sub-division and Headquarter are for each Division. The form
// fills them in; everything stays editable except a fixed Sub-division.
//   B&B / URO / STC  Sub-division MD Telesales; Headquarter is the location
//                    (e.g. KALAW) and the Zoho Salesperson follows as "STC | KALAW".
//   B2C              MD Telesales / B2C        HOS    Hospital / N/A
//   CLIDP            CLIDP / ON SITE           B2B    CRR or NBD / ON SITE
//   Patient Assistance Program order (B&B, URO, STC, HOS, B2C): Telesales / Telesales.
// For every Division except B&B/URO/STC the Salesperson stays the rep's own.
const TELESALES_TEAMS = ['B&B', 'URO', 'STC'];
const PAP_DIVISIONS = ['B&B', 'URO', 'STC', 'HOS', 'B2C'];
const PAP_PROGRAMS = ['DSWD', 'PCSO', 'Office of the President', 'Other'];
const divisionRule = (division, pap) => {
  if (pap && PAP_DIVISIONS.includes(division)) return { sub: 'Telesales', hq: 'Telesales' };
  if (TELESALES_TEAMS.includes(division)) return { sub: 'MD Telesales', hq: '', hqOptions: SUB_DIVISIONS_BY_DIVISION[division] || [], salespersonFromHq: true };
  if (division === 'B2C') return { sub: 'MD Telesales', hq: 'B2C' };
  if (division === 'HOS') return { sub: 'Hospital', hq: 'N/A' };
  if (division === 'CLIDP') return { sub: 'CLIDP', hq: 'ON SITE' };
  if (division === 'B2B') return { subOptions: ['CRR', 'NBD'], hq: 'ON SITE' };
  return null;
};

// Common delivery methods — offered as suggestions via SuggestField below
// (a native <datalist> before Sep 5, 2026 — see that component's comment),
// not a locked dropdown, since Zoho's own delivery_method field is free
// text (see the mapping doc).
const DELIVERY_METHOD_SUGGESTIONS = [
  'Own Rider / Company Vehicle',
  'LBC Express',
  'Grab Express',
  'J&T Express',
  'Lalamove',
  // Oct 24, 2026: long-distance couriers and bus / freight lines Dispatch uses (free text in Zoho, so these are suggestions only)
  'Air Asia',
  'Victory Liner',
  'Partas',
  'Homestocks',
  'AO Freight',
  'Daily Overland',
  'AP Cargo',
  'Customer Pick-up',
  'Distributor Delivery'
];

// Sep 19, 2026: PAYMENT_TERMS_SUGGESTIONS and paymentTermsProofHint moved to
// constants/paymentTerms.js — this used to be a locally-defined list that
// OrderDetailPage.jsx had ALSO hand-copied, identical at the time but with
// no shared source, so the two could only ever drift the next time either
// changed. See that file for the full history, including why PDC/NET are
// now explicit presets alongside Zoho's own list.

// Simple flat-rate tax presets for the per-line Tax column. Zero-Rated and
// VAT-Exempt both compute to ₱0 tax but are kept as distinct choices since
// they mean different things for Finance's own records — which one applies
// isn't something this form should guess, so nothing is pre-selected.
// Shared field wrapper — label on top, optional required marker and helper
// text underneath. Used throughout the redesigned "Order Details" card so
// every field reads the same way instead of the old spreadsheet grid.
const Field = ({ label, required, help, className = '', children }) => (
  <div className={className}>
    <label className="block text-xs font-bold uppercase tracking-wide text-ink-secondary mb-1.5">
      {label} {required && <span className="text-state-error">*</span>}
    </label>
    {children}
    {help && <p className="text-[11px] text-ink-secondary mt-1">{help}</p>}
  </div>
);

const inputClass =
  'w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue shadow-2xs transition-colors disabled:bg-surface disabled:text-ink-secondary';
const readOnlyPillClass =
  'w-full bg-surface border border-slate-200 rounded-lg px-3 py-2 text-sm font-semibold text-ink-primary flex items-center gap-2';

/**
 * A free-text input with a styled suggestions dropdown underneath it —
 * Delivery Method, Payment Terms, and Doctor Name all need "type anything,
 * but here's what's common" rather than a locked picklist (Zoho's own
 * fields behave the same way).
 *
 * Sep 5, 2026: replaces the native `<input list="...">` + `<datalist>`
 * pattern those three fields used before. A native datalist's dropdown
 * panel is painted entirely by the browser/OS, not by this app — it
 * ignores every bit of our CSS. On Windows with a dark OS theme, Chrome and
 * Edge render that panel dark-on-dark-background regardless of how the
 * page around it looks, which is exactly the mismatch a MedRep/management
 * user reported seeing. This is a small custom combobox instead, built the
 * same way ProductAutocomplete/CustomerAutocomplete already are (styled
 * list, click-outside-to-close) — the field is still fully free-typed,
 * never locked to one of these suggestions.
 */
const SuggestField = ({ value, onChange, suggestions = [], placeholder, className = inputClass }) => {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef(null);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const term = (value || '').trim().toLowerCase();
  const filtered = term
    ? suggestions.filter((s) => s.toLowerCase().includes(term))
    : suggestions;

  const handleSelect = (s) => {
    onChange(s);
    setIsOpen(false);
  };

  return (
    <div className="relative" ref={containerRef}>
      <input
        type="text"
        value={value}
        onChange={(e) => { onChange(e.target.value); setIsOpen(true); }}
        onFocus={() => setIsOpen(true)}
        placeholder={placeholder}
        className={className}
        autoComplete="off"
      />
      {isOpen && filtered.length > 0 && (
        <ul className="absolute left-0 right-0 top-full mt-1 bg-white border border-slate-200 shadow-lg rounded-lg z-20 max-h-52 overflow-y-auto divide-y divide-slate-100">
          {filtered.map((s) => (
            <li key={s}>
              <button
                type="button"
                onClick={() => handleSelect(s)}
                className="w-full text-left px-3 py-2 text-sm text-ink-primary hover:bg-surface focus:bg-surface focus:outline-none transition-colors"
              >
                {s}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

/**
 * OrderForm Component
 *
 * Implements:
 * - Step 1: React Query cached master data from useOrderData
 * - Step 2: Autocomplete integration via <CustomerAutocomplete /> and <ProductAutocomplete />
 * - Step 3: Cart state, per-line discount/tax, .reduce() totals, useMutation to /api/orders, and fast-track debug button.
 */
const OrderForm = ({ orderForMode = null, onChangeOrderOwner, onCancel, onSuccess }) => {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { isDebug } = useDebug();
  const { user } = useAuth();

  // Form State
  const [customerId, setCustomerId] = useState('');
  const [customerType, setCustomerType] = useState('credit');
  const [deliveryAddress, setDeliveryAddress] = useState('');
  const [deliveryNotes, setDeliveryNotes] = useState(''); // "Remarks"
  const [receiverName, setReceiverName] = useState('');
  const [receiverContactNo, setReceiverContactNo] = useState('');

  // New, Zoho-aligned order-level fields (Aug 30, 2026 redesign)
  const [deliveryMethod, setDeliveryMethod] = useState('');
  const [doctorName, setDoctorName] = useState('');
  const [orderSource, setOrderSource] = useState('');
  const [invoicingFrom, setInvoicingFrom] = useState('');
  const [termsAndConditions, setTermsAndConditions] = useState('');
  const [paymentTerms, setPaymentTerms] = useState('');

  // ── Sep 9, 2026: Master Form fields ────────────────────────────────────────
  //
  // `isDoctor` is deliberately '' (unanswered) rather than defaulting to Yes
  // or No — it is a required question, and a default would mean most orders
  // silently carry whichever answer happened to be pre-selected.
  const [isDoctor, setIsDoctor] = useState('');
  const [expectedShipmentDate, setExpectedShipmentDate] = useState('');
  const [customerTin, setCustomerTin] = useState('');
  const [glNumber, setGlNumber] = useState('');
  const [receiverType, setReceiverType] = useState('');
  // UI-only for now — files are listed here but never uploaded anywhere
  // (see the mapping doc: Zoho's `documents` field needs each file already
  // uploaded to Zoho first, which isn't built yet). Kept purely so the form
  // matches the field list and the UX is ready for that later.
  // Sep 4, 2026: proof of payment, staged here and uploaded immediately AFTER
  // the order is created. It cannot go up during the form: the storage path is
  // orders/<id>/... and there is no id until create returns. Staging the File
  // object in memory and uploading on success is what lets the MedRep attach it
  // where they naturally look for it without a temp path and a move.
  //
  // The previous "Attach File(s) to Sales Order" control lived here and was
  // dead — `// UI-only for now — files are listed here but never uploaded
  // anywhere`. It sat exactly where a MedRep would put the deposit slip, so it
  // was worse than nothing: it looked like filing and discarded the file.
  //
  // Sep 5, 2026: generalized to Zoho's own shape — "Attach File(s) to Sales
  // Order" — any number of files, each tagged with a type. `stagedAttachments`
  // is `[{ localId, file, fileType }]`; `localId` is a client-only key (React
  // list key + removal target) that never leaves the browser. Every file still
  // uploads AFTER order creation, same reason as before (no order id yet).
  const [stagedAttachments, setStagedAttachments] = useState([]);
  const [noProofReason, setNoProofReason] = useState('');
  const [noProofNote, setNoProofNote] = useState('');
  // Sep 29, 2026: why a MedRep in an Rx-required channel submitted without
  // a prescription. Cleared when they actually stage one.
  const [noRxReason, setNoRxReason] = useState('');

  // Does the staged list contain at least one 'payment_proof'-type file? Used
  // wherever the old code asked "is there a proof file" — the "no proof, say
  // why" reason is specifically about the ABSENCE of a payment_proof, not
  // about attachments in general, so an 'other'-only staged list still needs
  // a reason.
  const hasStagedProof = stagedAttachments.some(a => a.fileType === 'payment_proof');
  // Sep 29, 2026: does the staged list have at least one prescription? Clears
  // the noRxReason guard for Rx-required channels.
  const hasStagedRx = stagedAttachments.some(a => a.fileType === 'prescription');


  // "Sales Order Date (Automatic Today)" — fixed to today, never editable.
  // The server independently stamps this the same way on save, so this is
  // display-only and never sent with the request.
  const todayLabel = new Date().toLocaleDateString('en-PH', {
    year: 'numeric', month: 'long', day: 'numeric'
  });

  // Cart State: [{ productId, name, sku, quantity, rate, discount, taxOption }]
  const [items, setItems] = useState([]);
  // Sep 15, 2026: Dispatch's open stock announcements, for the warning under
  // the product search when an item in this order is flagged.
  const { data: stockAnnouncements = [] } = useStockAnnouncements();
  // Nov 14, 2026: products on an open Buy 1 Take 1 promo (Dispatch / Finance). The server adds the
  // free line (same quantity, ₱0) when the order is created; the form shows it before submitting.
  const b1t1Ids = new Set((stockAnnouncements || []).filter((a) => a.kind === 'promo_b1t1').map((a) => String(a.product_id)));
  const b1t1Free = (item) => (b1t1Ids.has(String(item.productId)) && Number(item.rate) > 0 ? Number(item.quantity) || 0 : 0);
  const B1T1Badge = ({ item }) => {
    const free = b1t1Free(item);
    if (!free) return null;
    return (
      <span className="mt-0.5 inline-flex items-center gap-1 rounded-full border border-fuchsia-200 bg-fuchsia-50 px-2 py-0.5 text-[11px] font-bold text-fuchsia-800 whitespace-nowrap">
        🎁 Buy 1 Take 1 · +{free} free
      </span>
    );
  };
  // Nov 14, 2026 (Aaron): the free item as its own line under the paid one — same medicine, same
  // quantity, ₱0, locked (it follows the paid line's quantity). The server adds the real line on
  // submit (services/promoService.js); these rows show it before then.
  const FreeTag = () => (
    <span className="inline-flex items-center gap-1 rounded-full border border-fuchsia-200 bg-fuchsia-50 px-2 py-0.5 text-[11px] font-bold text-fuchsia-800 whitespace-nowrap">
      🎁 Free · Buy 1 Take 1
    </span>
  );
  const FreeRowDesktop = ({ item }) => (
    <tr className="bg-fuchsia-50/40">
      <td className="px-4 py-3 min-w-[11rem]">
        <p className="font-semibold text-ink-primary whitespace-nowrap">{item.name}</p>
        <span className="text-[11px] font-mono text-ink-secondary">{item.sku}</span>
        <div className="mt-0.5"><FreeTag /></div>
      </td>
      <td className="px-3 py-3 text-center">
        <span className="inline-block w-16 text-center border border-slate-200 bg-slate-50 rounded py-1 text-xs font-bold text-ink-primary" title="Follows the quantity bought">{b1t1Free(item)}</span>
      </td>
      <td className="px-3 py-3 text-right font-mono text-xs font-bold text-ink-primary">0.00</td>
      <td className="px-3 py-3 text-right font-mono text-xs text-ink-secondary">0</td>
      <td className="px-3 py-3 text-center text-[11px] font-semibold text-ink-secondary">{lineTaxLabel(item)}</td>
      <td className="px-4 py-3 text-right font-bold text-ink-primary font-mono whitespace-nowrap">{peso(0)}</td>
      <td className="px-3 py-3 text-center text-[10px] text-ink-secondary" title="Added automatically; remove the paid line to remove it">auto</td>
    </tr>
  );
  // Sep 18, 2026: out_of_stock/low_stock items currently in the cart — the
  // two kinds worth stopping to ask about. back_in_stock/stock_update are
  // informational, not a problem to justify proceeding past.
  const flaggedStockItems = React.useMemo(() => {
    const inOrder = new Set(items.map((i) => String(i.productId)));
    return (stockAnnouncements || []).filter(
      (a) => inOrder.has(String(a.product_id)) && ['out_of_stock', 'low_stock'].includes(a.kind)
    );
  }, [items, stockAnnouncements]);
  const [stockWarningOpen, setStockWarningOpen] = useState(false);
  const [stockWarningNote, setStockWarningNote] = useState('');
  // Which exact set of product ids the rep already said "proceed anyway"
  // for — a plain proceeded:true flag would still let a NEWLY added flagged
  // item slip through unasked, or leave a stale note attached to an order
  // whose flagged item was since removed and swapped for a different one.
  const [acknowledgedFor, setAcknowledgedFor] = useState(null);
  const flaggedIdsKey = [...new Set(flaggedStockItems.map((a) => a.product_id))].sort().join(',');
  const stockWarningPending = flaggedStockItems.length > 0 && acknowledgedFor !== flaggedIdsKey;
  // Sep 14, 2026: Zoho's "Item Tax Preference" for the whole order. Inclusive
  // by default: read back from the live org, Zoho has priced every order this
  // app sent with VAT inside the rate, so this is how customers are billed.
  const [taxInclusive, setTaxInclusive] = useState(true);

  // Post-submission success state
  const [submittedOrder, setSubmittedOrder] = useState(null);
  const [isReviewOpen, setIsReviewOpen] = useState(false);

  // Step 1: Query hooks
  //
  // Sep 2, 2026: the dropdown lists ACTIVE clients by default. Inactive ones
  // (deactivated in Zoho — mirrored into is_active by the customer sync) are
  // fetched only when the MedRep asks, and even then are shown greyed out and
  // unselectable, because Zoho rejects a Sales Order raised against an
  // inactive contact. Showing them beats hiding them: "this client exists and
  // is inactive" is a real answer, where a silently missing row just reads as
  // a typo. Same treatment inactive products already get.
  const [showInactiveCustomers, setShowInactiveCustomers] = useState(false);
  const { data: customersData, isLoading: loadingCustomers } = useCustomers(showInactiveCustomers);
  // Sep 2, 2026 (2): this list is now a small, server-capped sample (25),
  // NOT every customer. The searchable dropdown queries the server itself —
  // see CustomerAutocomplete. What is left here is only what still needs a
  // handful of rows: the Test Mode auto-fill buttons, and the gate flag.
  const customers = customersData?.customers || [];
  const inactiveCustomerCount = customersData?.inactiveCount ?? 0;
  const testCustomerGateEnabled = !!customersData?.testCustomerGateEnabled;
  const { data: products = [], isLoading: loadingProducts } = useProducts();

  // Held as an object rather than looked up by id, because there is no
  // longer a full list to look it up in.
  const [selectedCustomer, setSelectedCustomer] = useState(null);

  // ── Sep 9, 2026: the hospital variant of this form ─────────────────────────
  //
  // One selected customer decides it. Everything downstream — which fields are
  // required, which attachments are demanded, what the review screen shows —
  // reads these three, so there is one definition of "this is a hospital
  // order" rather than a category check repeated at each site.
  //
  // Declared HERE, immediately after `selectedCustomer`, and not up with the
  // other derived values near the top of this component. `const` is not
  // hoisted the way `var` is: reading `selectedCustomer` above its own
  // declaration throws "Cannot access 'selectedCustomer' before
  // initialization" and takes the whole form down with it. That is a RUNTIME
  // error — the bundler compiles it happily — so the only thing that catches
  // it is opening the page.
  const isHospitalOrder = HOSPITAL_CATEGORIES.includes(
    String(selectedCustomer?.category || '').toLowerCase()
  );

  // What is staged, for the hospital checklist's ticks. Sep 15, 2026: the
  // checklist no longer gates submission (see isFormValid), so nothing else
  // reads it.
  const stagedTypes = new Set(stagedAttachments.map(a => a.fileType));

  // Doctor Name is only typed when the customer is NOT the doctor. When they
  // are, the field is the customer's own name — asking someone to retype what
  // is already on screen is how a form gets a typo instead of an answer.
  //
  // Sep 11, 2026: no longer required on an ordinary order; still required on a
  // hospital one (see isFormValid).
  const effectiveDoctorName = isDoctor === 'yes'
    ? (selectedCustomer?.name || '')
    : doctorName;

  // Sep 2, 2026: "raise this order as…" — TEST_MODE + admin only.
  //
  // In Test Mode an admin passes every role gate, so they can reach this
  // form; until now their order was silently attributed to the one seeded
  // medrep@getmeds.ph account (auditService's resolveActor). That was
  // harmless when nothing was per-MedRep and is not any more: each MedRep
  // now carries their own Zoho Salesperson, and testing one means being able
  // to order AS them without logging out and back in.
  //
  // Whether the picker appears is the SERVER's decision, not
  // VITE_TEST_MODE's — /api/orders/meta/medreps returns enabled:false for
  // everyone else, and create() independently ignores `medrep_id` unless the
  // same four conditions hold. Two places would drift; the server's is the
  // one that counts.
  // Seeded from the pre-form choice (OrderForWhoModal). Back office still sets
  // it from the dropdown inside the form.
  const [actingMedrepId, setActingMedrepId] = useState('');
  /**
   * BOX 1's value — the Zoho Salesperson actually sent.
   *
   * Empty means "follow the account", which is what mySalesperson resolves
   * below. Typed or picked, it wins: a rep covering several Salespersons, or
   * raising an order that belongs under a different one, says so here.
   */
  const [zohoSalespersonChoice, setZohoSalespersonChoice] = useState('');

  const { data: medrepPicker } = useQuery({
    queryKey: ['order-medreps'],
    queryFn: async () => (await client.get('/api/orders/meta/medreps')).data.data,
    staleTime: 1000 * 60 * 5
  });
  const canPickMedrep = !!medrepPicker?.enabled;
  // A MedRep gets the two-way choice; admin and management keep the optional
  // dropdown, because blank means something different for them.
  // Sep 22, 2026: 'team_lead' gets the same two-way choice a MedRep does —
  // "myself" (their own account, which per NewOrderPage.jsx's
  // SalespersonNotice must carry its own Zoho Salesperson) or "another
  // MedRep", which the backend already scopes to their own team (see
  // orders.controller.js's getMedreps/resolveOrderMedrep) — so
  // colleagueAccounts below is naturally just their team, nothing else to
  // change here.
  const isRepChoosing = canPickMedrep && ['medrep', 'team_lead'].includes((user?.role || '').toLowerCase());
  const medrepOptions = medrepPicker?.medreps || [];
  // Themselves excluded — "for myself" is the other answer, and offering it
  // here invites picking the one that does not clear the mode.
  const colleagueAccounts = medrepOptions.filter((m) => String(m.id) !== String(user?.id));
  const actingMedrep = canPickMedrep
    ? medrepOptions.find(m => String(m.id) === String(actingMedrepId)) || null
    : null;

  // Seeded from the owner, then left alone.
  //
  // Keyed on who the order is FOR, so switching colleague re-seeds — but it
  // does not run on every render, which would overwrite a rep who deliberately
  // typed a different Salesperson the moment anything else on the form
  // changed.
  const seededFor = useRef(null);
  useEffect(() => {
    if (!isRepChoosing) return;
    const ownerKey = orderForMode === 'other' ? `other:${actingMedrepId}` : 'self';
    if (seededFor.current === ownerKey) return;
    const owner = orderForMode === 'other' ? actingMedrep : user;
    const ownersOwn = (owner?.salesperson || '').trim();
    // Only re-seed when the new owner HAS one. Otherwise leave what is there:
    // picking the Salesperson first and the account second is a normal order
    // of work, and blanking the field at that point silently discards a
    // deliberate choice — which is exactly what happened when an account with
    // no Salesperson was selected after one had been picked.
    if (!ownersOwn) {
      seededFor.current = ownerKey;
      return;
    }
    seededFor.current = ownerKey;
    setZohoSalespersonChoice(ownersOwn);
  }, [isRepChoosing, orderForMode, actingMedrepId, actingMedrep, user]);
  // The pre-form choice is the only source for a rep, so there is no stale
  // selection to guard against here any more.
  const effectiveMedrepId = actingMedrepId;
  // Sep 5, 2026: the picker also appears for management (production pilot
  // use), not just TEST_MODE admin — see /api/orders/meta/medreps.
  //
  // Sep 5, 2026 (4): selecting a MedRep here is OPTIONAL again for
  // Management (it was briefly required — see resolveOrderMedrep's Sep 5
  // (4) note on the backend). Left blank, the order is attributed to the
  // Management account itself, and Division/Salesperson below become
  // manual fields instead of a read-only mirror of an account.
  // Sep 9, 2026: renamed from isManagementUser and widened to include admin.
  //
  // Every branch this gates asks the same underlying question — "is this order
  // being raised from the back office rather than by the MedRep it belongs
  // to?" — and admin answers it identically to management: their own account
  // has no Division and no Salesperson, so they pick a MedRep or type both
  // manually, and the "no proof of payment, say why" prompt is not aimed at
  // them. Naming it after one role was what made an admin's version of this
  // form silently behave like a MedRep's.
  const isBackOffice = ['management', 'admin'].includes((user?.role || '').toLowerCase());
  // Sep 5, 2026 (4): Zoho's own known Salesperson names, for the manual
  // Salesperson field below — same gate as medrepOptions above (server
  // decides via `enabled`), so this is empty for anyone who can't use it.
  //
  // Sep 11, 2026: the picked MedRep's own Salespersons lead the list — a rep
  // can cover several, and those are the likeliest right answers.
  const actingMedrepSalespersons = (actingMedrep?.salespersons || []).map((s) => s.salesperson);
  // Zoho's full list, as returned by /api/orders/meta/medreps.
  const allZohoSalespersons = medrepPicker?.salespersons || [];
  const salespersonSuggestions = [
    ...actingMedrepSalespersons,
    ...(medrepPicker?.salespersons || []).filter((n) => !actingMedrepSalespersons.includes(n))
  ];

  // Sep 11, 2026: a MedRep may cover several Zoho Salespersons (see
  // user_salespersons in schema.pg.sql) and picks one per order. This is their
  // own list; the server accepts only these, and sending none means primary.
  const { data: mySalespersonStatus } = useQuery({
    queryKey: ['my-salespersons'],
    queryFn: async () =>
      (await client.get('/api/orders/meta/salesperson', { skipAuthRedirect: true })).data.data,
    enabled: !!user && !isBackOffice,
    staleTime: 1000 * 60 * 5
  });
  const myOwnSalespersons = mySalespersonStatus?.salespersons || [];

  /**
   * The Salespersons belonging to whoever this order is FOR.
   *
   * Listed first in the picker and labelled "theirs". Raising an order for a
   * colleague who covers three Salespersons should not mean searching 198
   * names for one of the three.
   */
  // Oct 10, 2026: raising for someone else, the raiser's own Salespersons are offered too (after
  // the owner's): a MedRep covering a Leader can still file the order under their own.
  const ownerSalespersons = actingMedrep
    ? [...new Set([
        ...(actingMedrep.salespersons || []).map((x) => x.salesperson).filter(Boolean),
        ...myOwnSalespersons.map((x) => x.salesperson).filter(Boolean)
      ])]
    // For a rep's own order: their whole list, not just the primary —
    // /api/orders/meta/salesperson returns every Salesperson on the account.
    : (myOwnSalespersons.length
        ? myOwnSalespersons.map((x) => x.salesperson).filter(Boolean)
        : (user?.salesperson ? [user.salesperson] : []));

  /** Who the order is for, for use in the Salesperson field's own copy. */
  const ownerOwnerLabel = actingMedrep
    ? (actingMedrep.display_name || actingMedrep.name)
    : 'Your account';

  const [ownSalespersonChoice, setOwnSalespersonChoice] = useState('');

  // Aug 30, 2026: the backend stamps every live Zoho Sales Order created
  // while the TEST-customer gate is on with a fixed "TEST | MEDREP"
  // Salesperson (see LiveZohoAdapter.createSalesOrder — this Zoho org
  // requires a Salesperson on every Sales Order). Show that same value here
  // instead of the logged-in user's name whenever a TEST customer is
  // selected, so what's on screen matches what actually reaches Zoho.
  //
  // Aug 31, 2026 (7): generalized from a single hardcoded TEST-CUSTOMER_1
  // id/name check. The backend's getCustomers already filters this very
  // dropdown down to only the designated TEST customers whenever the gate
  // is on (see orders.controller.js's checkTestCustomerGate, now backed by
  // ZOHO_TEST_CUSTOMER_IDS — a list, not a single id) — so if the gate is
  // on, ANY customer selectable here already IS a test customer.
  //
  // Sep 2, 2026: the per-MedRep mapping that was deferred above now exists.
  // `user.salesperson` is the generated "<division> | <display name>" from
  // sign-up (e.g. "TEST | Aaron Manila"), carried on every authenticated
  // request by requireAuth. The precedence below mirrors
  // LiveZohoAdapter.createSalesOrder EXACTLY, and that is the whole point of
  // this line — it is a read-only mirror of what will be sent, so it has to
  // agree with it in every branch:
  //
  //   1. the rep's own Salesperson, when their account has one — it wins
  //      even on a TEST order, same as in the adapter;
  //   2. otherwise the TEST | MEDREP stand-in, but only on a TEST order;
  //   3. otherwise nothing, and the field says so rather than falling back
  //      to user.name — showing a name that will NOT be sent is worse than
  //      showing none, because it reads like a working mapping.
  //
  // When an admin has picked a MedRep to raise the order as (above), it is
  // THAT rep's Salesperson that goes to Zoho — same row the backend reads —
  // so it is theirs that belongs on screen.
  //
  // Sep 7, 2026 (4): the "otherwise the logged-in account" fallback below is
  // now MedRep-only. A Management/admin account is not a field rep and has
  // no real Salesperson of its own — a seeded account's Division is a
  // placeholder (e.g. "Management"), not one of the real DIVISIONS Zoho
  // recognizes, so `user.salesperson` for Management is guaranteed junk
  // ("Management | Test Manager", say). Falling back to it here used to
  // silently pre-fill the Salesperson override with that junk value
  // whenever Management left "Create this order for" blank — this account
  // is the "Admin" who created the order (see orders.controller.js's
  // onBehalfOf audit note), never the Salesperson; the Salesperson is
  // always the picked MedRep, or one Management types manually below.
  const isTestCustomerSelected = !!selectedCustomer && testCustomerGateEnabled;
  // Box 1 wins when a rep has set it. Otherwise it follows the account the
  // order belongs to — the colleague's when raising for one, the rep's own
  // otherwise — which is what box 1 is seeded with below.
  const mySalesperson = (
    (isRepChoosing && zohoSalespersonChoice)
      ? zohoSalespersonChoice
      : (actingMedrep ? actingMedrep.salesperson : (isBackOffice ? '' : (ownSalespersonChoice || user?.salesperson)))
    || ''
  ).trim();
  const displaySalesPerson =
    mySalesperson || (isTestCustomerSelected ? 'TEST | MEDREP' : 'Not set');

  // Sep 2, 2026: Division and Sub-division are their own custom fields on
  // this org's Sales Order (cf_division / cf_sub_division) and are sent with
  // every order, so they are shown rather than left invisible. Read from the
  // SAME source as the Salesperson above — the acting MedRep when an admin
  // has picked one, otherwise the logged-in account (MedRep only — see the
  // Sep 7 (4) note above) — because the backend reads all three from one
  // user row and the screen must not imply otherwise.
  const myDivision = ((actingMedrep ? actingMedrep.division : (isBackOffice ? '' : user?.division)) || '').trim();
  const mySubDivision = ((actingMedrep ? actingMedrep.sub_division : (isBackOffice ? '' : user?.sub_division)) || '').trim();

  // Sep 5, 2026 (4): Division and Salesperson, manually typed — Management
  // ONLY (a MedRep's own account values above are never overridden; these
  // two inputs simply aren't rendered for them — see the Fields below).
  // Starts out equal to whatever myDivision/mySalesperson already show
  // (the picked MedRep's own account, or blank when none is picked) and
  // resets whenever that changes, same reasoning as subDivisionInput below
  // — switching MedRep should not silently carry over an override that was
  // typed for someone else. From there Management can freely edit either
  // one, or leave it blank to fall back to the account value (or nothing).
  const [divisionOverride, setDivisionOverride] = useState(myDivision);
  useEffect(() => {
    setDivisionOverride(myDivision);
  }, [myDivision]);
  const [salespersonOverride, setSalespersonOverride] = useState(mySalesperson);
  useEffect(() => {
    setSalespersonOverride(mySalesperson);
  }, [mySalesperson]);

  // Oct 30, 2026: the Division follows the Zoho Salesperson picked. Nicka holds
  // "CLIDP | NICKA" (primary) and "MT | 1"; picking MT | 1 makes this an MT order.
  // Only a Division this effect set is put back when the name goes back to the primary,
  // so a Division chosen by hand is left alone. See constants/divisions.js.
  const primarySalesperson = ((actingMedrep ? actingMedrep.salesperson : (isBackOffice ? '' : user?.salesperson)) || '').trim();
  const chosenSalesperson = ((isBackOffice ? salespersonOverride : mySalesperson) || '').trim();
  const autoDivision = useRef('');
  useEffect(() => {
    const d = divisionForSalesperson({
      salesperson: chosenSalesperson, primarySalesperson, accountDivision: myDivision, divisions: DIVISIONS
    }) || '';
    if (d && d !== myDivision) {
      autoDivision.current = d;
      setDivisionOverride(d);
    } else if (autoDivision.current) {
      setDivisionOverride((cur) => (cur === autoDivision.current ? myDivision : cur));
      autoDivision.current = '';
    }
  }, [chosenSalesperson, primarySalesperson, myDivision]);
  // The Division actually in effect for THIS order right now — Management's
  // typed override when present, else the account value. Feeds the
  // Sub-division options below exactly like the backend's effectiveDivision
  // feeds its own Sub-division check, so the two never disagree about which
  // branch list applies.
  // Oct 2, 2026: a MedRep can change Division on THIS order too (it starts on
  // their account's value); only this order is affected, never the account.
  const effectiveDivision = divisionOverride || myDivision;

  // Nov 14, 2026 (Aaron): and the Salesperson follows the Division. Nicka (CLIDP | NICKA and
  // MT | 1) choosing Division MT used to keep CLIDP | NICKA, so the order went to Zoho as MT with
  // her CLIDP name and counted under CLIDP. Runs only when the Division changes, so a Salesperson
  // picked by hand afterwards is kept.
  useEffect(() => {
    const current = (isBackOffice ? salespersonOverride : mySalesperson) || '';
    const names = isBackOffice ? actingMedrepSalespersons : ownerSalespersons;
    const pick = salespersonForDivision({ division: effectiveDivision, current, names });
    if (!pick) return;
    if (isBackOffice) setSalespersonOverride(pick);
    else if (isRepChoosing) setZohoSalespersonChoice(pick);
    else setOwnSalespersonChoice(pick);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveDivision]);

  // Sep 5, 2026 (3): Sub-division is editable ON THIS ORDER, by whoever is
  // raising it — medrep or management — unlike Division and Salesperson,
  // which stay tied to the ordering MedRep's account above. Starts out
  // equal to the account's own default (`mySubDivision`) and resets to it
  // whenever that default changes — i.e. when the account loads, or when
  // management switches which MedRep they're raising the order for — so
  // switching MedRep never silently carries over a Sub-division that
  // belonged to a different Division. From there the field can be freely
  // edited before submitting.
  // Sep 14, 2026: Headquarter — per order, free text, no account default.
  // Sent as Zoho's "Headquarter" custom field; blank is not sent.
  const [headquarterInput, setHeadquarterInput] = useState('');
  const [subDivisionInput, setSubDivisionInput] = useState(mySubDivision);
  useEffect(() => {
    setSubDivisionInput(mySubDivision);
  }, [mySubDivision]);

  // Oct 2, 2026: Patient Assistance Program, and the Division rules above.
  const [papOn, setPapOn] = useState(false);
  const [papProgram, setPapProgram] = useState('');
  const papEffective = papOn && PAP_DIVISIONS.includes(effectiveDivision);
  // Nov 16, 2026 (Aaron): someone in the PAP department (Fhaye) starts every order as a PAP order.
  const inPapDept = (medrepPicker?.my_departments || []).some((d) => String(d).trim().toLowerCase() === 'pap');
  const papDefaulted = useRef(false);
  useEffect(() => {
    if (inPapDept && !papDefaulted.current) { papDefaulted.current = true; setPapOn(true); }
  }, [inPapDept]);
  // The programme IS the Source in Zoho (DSWD, PCSO, Office of the President), and Source is what
  // puts the order on Dispatch's PAP tab. Filled in when picked; still editable.
  useEffect(() => {
    if (papEffective && ORDER_SOURCES.includes(papProgram)) setOrderSource(papProgram);
  }, [papEffective, papProgram]);
  const rule = divisionRule(effectiveDivision, papEffective);
  // Re-applied when the Division, PAP or the MedRep changes — not on every
  // keystroke, so a Headquarter the rep types is theirs to keep.
  useEffect(() => {
    if (!rule) return;
    if (rule.sub) setSubDivisionInput(rule.sub);
    else if (rule.subOptions) setSubDivisionInput((prev) => (rule.subOptions.includes(prev) ? prev : ''));
    setHeadquarterInput(rule.hq);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveDivision, papEffective, mySubDivision]);

  // null when the Division in effect (see effectiveDivision above) has no
  // fixed Sub-division list — the field renders free text in that case,
  // same as Sign Up/Profile Settings.
  const subDivisionOptions = SUB_DIVISIONS_BY_DIVISION[effectiveDivision] || null;

  // B&B / URO / STC: the Zoho Salesperson follows the Headquarter — "STC | KALAW"
  // — when Zoho has that name. Only a value this effect set is ever cleared
  // again, so a Salesperson the rep picked by hand is left alone.
  const autoSalesperson = useRef('');
  useEffect(() => {
    if (!isRepChoosing && !isBackOffice) return;
    const names = medrepPicker?.salespersons || [];
    let cand = '';
    if (rule?.salespersonFromHq && headquarterInput.trim()) {
      const want = `${effectiveDivision} | ${headquarterInput.trim()}`.toLowerCase();
      cand = names.find((n) => String(n).toLowerCase() === want) || '';
    }
    const current = isBackOffice ? salespersonOverride : zohoSalespersonChoice;
    const set = isBackOffice ? setSalespersonOverride : setZohoSalespersonChoice;
    if (cand) {
      autoSalesperson.current = cand;
      if (current !== cand) set(cand);
    } else if (autoSalesperson.current && current === autoSalesperson.current) {
      set('');
      autoSalesperson.current = '';
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveDivision, headquarterInput, papEffective, medrepPicker]);

  // ── Dec 4, 2026: unfinished entries kept in this browser for a few hours (hooks/useFormDraft.js) ──
  // Declared AFTER the automatic fills above on purpose. A restore sets everything at once, then the
  // fills above react to the restored Division / Salesperson / PAP and may overwrite the fields they
  // own. The second pass below runs after them in the same commit and puts those fields back to what
  // was saved (which was already a settled state when it was typed). Files cannot be kept.
  const draftValue = {
    customerId, selectedCustomer, customerType, deliveryAddress, deliveryNotes, receiverName, receiverContactNo,
    deliveryMethod, doctorName, orderSource, invoicingFrom, termsAndConditions, paymentTerms, isDoctor,
    expectedShipmentDate, customerTin, glNumber, receiverType, noProofReason, noProofNote, noRxReason, items,
    taxInclusive, actingMedrepId, zohoSalespersonChoice, ownSalespersonChoice, divisionOverride, salespersonOverride,
    headquarterInput, subDivisionInput, papOn, papProgram
  };
  const restoredOwned = useRef(null);
  const [restoreTick, setRestoreTick] = useState(0);
  const orderDraft = useFormDraft(`order-form:${orderForMode || 'self'}`, draftValue, {
    note: 'Attachments are not kept; add them again.',
    // Only what the person entered counts: Division, Sub-division and the like fill themselves in on opening.
    hasContent: (d) => Boolean(d.customerId || (d.items && d.items.length) || d.deliveryNotes || d.doctorName || d.glNumber || d.noProofNote || d.expectedShipmentDate),
    onRestore: (d) => {
      selectedCustomerIdRef.current = d.customerId ? String(d.customerId) : '';
      setCustomerId(d.customerId || ''); setSelectedCustomer(d.selectedCustomer || null); setCustomerType(d.customerType || 'credit');
      setDeliveryAddress(d.deliveryAddress || ''); setDeliveryNotes(d.deliveryNotes || ''); setReceiverName(d.receiverName || '');
      setReceiverContactNo(d.receiverContactNo || ''); setDeliveryMethod(d.deliveryMethod || ''); setDoctorName(d.doctorName || '');
      setInvoicingFrom(d.invoicingFrom || ''); setTermsAndConditions(d.termsAndConditions || ''); setPaymentTerms(d.paymentTerms || '');
      setIsDoctor(d.isDoctor || ''); setExpectedShipmentDate(d.expectedShipmentDate || ''); setCustomerTin(d.customerTin || '');
      setGlNumber(d.glNumber || ''); setReceiverType(d.receiverType || ''); setNoProofReason(d.noProofReason || '');
      setNoProofNote(d.noProofNote || ''); setNoRxReason(d.noRxReason || ''); setItems(Array.isArray(d.items) ? d.items : []);
      setTaxInclusive(d.taxInclusive !== false); setActingMedrepId(d.actingMedrepId || ''); setPapOn(Boolean(d.papOn));
      setPapProgram(d.papProgram || '');
      // Division in the FIRST pass: its rules (Headquarter, Sub-division, Salesperson) then run in this
      // same commit, and the second pass below, declared after them, puts the saved values back.
      setDivisionOverride(d.divisionOverride ?? '');
      restoredOwned.current = d;
      setRestoreTick((t) => t + 1);
    }
  });
  useEffect(() => {
    const d = restoredOwned.current;
    if (!d) return;
    restoredOwned.current = null;
    setDivisionOverride(d.divisionOverride ?? ''); setSalespersonOverride(d.salespersonOverride ?? '');
    setZohoSalespersonChoice(d.zohoSalespersonChoice ?? ''); setOwnSalespersonChoice(d.ownSalespersonChoice ?? '');
    setSubDivisionInput(d.subDivisionInput ?? ''); setHeadquarterInput(d.headquarterInput ?? ''); setOrderSource(d.orderSource || '');
  }, [restoreTick]);

  // Doctor Name is manual free text, but pre-filled with suggestions drawn
  // from customers already tagged category='doctor' (populated by
  // Management in the Clients Directory, itself sourced from the Zoho
  // contacts sync) — "manual, but if there's a doctor from Zoho, get it."
  // Sep 2, 2026 (2): its own bounded query. This used to filter the full
  // customer array for category='doctor' — which only worked while the whole
  // table was in the browser, and was a large part of why it was.
  const { data: doctorData } = useQuery({
    queryKey: ['customers-doctors'],
    queryFn: () => fetchCustomers({ category: 'doctor', limit: 100 }),
    staleTime: 1000 * 60 * 5
  });
  const doctorSuggestions = Array.from(
    new Set((doctorData?.data?.customers || []).map(c => c.name).filter(Boolean))
  );

  // Aug 27, 2026: fetching the live address from Zoho (see below) — shown
  // as a small inline spinner next to the Address field so a MedRep knows
  // why it might still be blank for a second right after picking someone.
  const [isFetchingZohoAddress, setIsFetchingZohoAddress] = useState(false);
  // Tracks which customer is *currently* selected, read synchronously
  // inside the async fetch below — a ref rather than reading `customerId`
  // from closure, so a fast second selection can't have its own result
  // clobbered by an earlier request that resolves late.
  const selectedCustomerIdRef = useRef('');

  // Customer change handler
  const handleCustomerChange = (c) => {
    if (!c) return;
    selectedCustomerIdRef.current = String(c.id);
    setCustomerId(c.id);
    setSelectedCustomer(c);
    setCustomerType(c.type || 'credit');
    // Fill in whatever's already cached locally immediately (instant, no
    // network wait) — this is what's usually already there from a
    // previous sync/selection.
    setDeliveryAddress(c.address || '');
    setReceiverName(c.contact_person || '');
    setReceiverContactNo(c.contact_number || '');
    // Sep 9, 2026: the TIN comes with the customer when Zoho has one. Editable
    // when it does not — Zoho refuses a Sales Order for a business-subtype
    // contact with an empty TIN, so the MedRep supplying it here is what
    // unblocks the order (orders.controller.js writes it through to the
    // contact before creating the Sales Order).
    setCustomerTin(c.tin || '');
    // Answers that were about the PREVIOUS customer. Left standing, "Is
    // Doctor: Yes" from one customer would silently carry onto the next.
    setIsDoctor('');
    setDoctorName('');

    // Aug 27, 2026: Zoho's bulk contact sync (customers.controller.js's
    // syncFromZoho) never receives billing_address — Zoho's List Contacts
    // response doesn't carry it, only the single "Get a Contact" detail
    // call does. So the moment a MedRep actually picks this customer, ask
    // for that detail once (read-only — GET /api/customers/:id/address-from-zoho)
    // and fill the Address/Receiver/Contact No. fields in with the real
    // thing once it comes back. Race-guarded via the ref above: if the
    // MedRep has already moved on to a different customer by the time this
    // resolves, its result is discarded rather than overwriting the screen.
    setIsFetchingZohoAddress(true);
    fetchCustomerZohoAddress(c.id)
      .then((res) => {
        if (selectedCustomerIdRef.current !== String(c.id)) return; // moved on already — discard
        const d = res?.data;
        if (d) {
          if (d.address) setDeliveryAddress(d.address);
          if (d.contact_person) setReceiverName(d.contact_person);
          if (d.contact_number) setReceiverContactNo(d.contact_number);
          // Sep 18, 2026: a TIN, name, or email corrected straight in Zoho —
          // this is the moment it actually matters, right as the order is
          // being raised for this customer, rather than waiting on the next
          // admin-triggered Sync from Zoho. `selectedCustomer` is what the
          // review screen and the created order's customer read, so the
          // name/email fix has to land there, not only in the database row
          // the server just updated.
          if (d.tin) setCustomerTin(d.tin);
          if (d.name || d.email) {
            setSelectedCustomer((prev) =>
              prev && String(prev.id) === String(c.id) ? { ...prev, name: d.name || prev.name, email: d.email || prev.email } : prev
            );
          }
        }
      })
      .catch((err) => {
        // Non-fatal — the locally-cached values set above still stand.
        console.warn('Could not fetch live address from Zoho for this customer:', err);
      })
      .finally(() => {
        if (selectedCustomerIdRef.current === String(c.id)) setIsFetchingZohoAddress(false);
      });
  };

  const handleCustomerClear = () => {
    selectedCustomerIdRef.current = '';
    setCustomerId('');
    setSelectedCustomer(null);
    // Sep 9, 2026: clear what belonged to that customer, for the same reason
    // handleCustomerChange resets them — see the note there.
    setCustomerTin('');
    setIsDoctor('');
    setDoctorName('');
    setGlNumber('');
    setReceiverType('');
    setIsFetchingZohoAddress(false);
  };

  // Step 2: Autocomplete item selection
  const handleProductSelect = (product) => {
    // Nov 14, 2026 (Aaron): the same medicine picked again is a NEW line, not +1 on the first.
    // That is how a 2+1 or a special deal is entered: Sugamaget 2 at ₱300, then Sugamaget 1 at ₱0.
    const alreadyIn = items.some(i => String(i.productId) === String(product.id));
    setItems([...items, newItemRow(product)]);
    toast.success(alreadyIn
      ? `Added ${product.name} again, on a new line (set its quantity and price)`
      : `Added ${product.name} to order`);
  };

  // Dec 9, 2026: scan a purchase order or prescription. Lines matched to a product are added with
  // their quantity (all editable); the rest are listed to pick by hand.
  const [scanLeftovers, setScanLeftovers] = useState([]);
  const addScannedItems = (fields) => {
    const lines = (fields.items && Array.isArray(fields.items.value)) ? fields.items.value : [];
    const byId = new Map(products.map((p) => [String(p.id), p]));
    const rows = [];
    const left = [];
    for (const l of lines) {
      const prod = l.product && byId.get(String(l.product.product_id));
      if (prod) rows.push({ ...newItemRow(prod), quantity: Math.max(1, Number(l.qty) || 1) });
      else left.push(l);
    }
    if (rows.length) setItems((cur) => [...cur, ...rows]);
    setScanLeftovers(left);
    if (rows.length) toast.success(`Added ${rows.length} item${rows.length === 1 ? '' : 's'} from the scan. Check the quantities and prices.`);
  };

  // Nov 14, 2026 (Aaron): one product line as the order needs it (used by search and by scan).
  function newItemRow(product) {
    return {
        productId: product.id,
        name: product.name,
        sku: product.sku,
        rate: Number(product.unit_price || 0),
        unit: product.unit || 'unit',
        quantity: 1,
        discount: 0,
        // Sep 14, 2026: starts mirroring the item's own Zoho tax.
        // Sep 18, 2026: no longer locked to it — see the Tax column's
        // header note. `taxOption` just picks the closest preset so the
        // select opens on a sensible default; changing it overrides both
        // taxPercent/taxLabel below (see handleTaxOptionChange). The real
        // Zoho tax is kept separately, unedited, so the select's tooltip
        // can still say what it actually is.
        taxOption: inferTaxOption(product.tax_percentage, product.tax_name),
        taxPercent: product.tax_percentage ?? null,
        taxLabel: product.tax_name ?? null,
        zohoTaxPercent: product.tax_percentage ?? null,
        zohoTaxLabel: product.tax_name ?? null,
        // Sep 18, 2026: why this line is priced the way it is — a discount
        // agreed with the customer, a rate override — so Management and
        // Finance see the reason next to the number, not just the number.
        priceRemark: '',
        // Sep 22, 2026: '' means "follow the order's own Invoicing From" —
        // every item's default. Set to the other entity to split this
        // order into two Zoho Sales Orders — see the column below.
        invoicingFrom: ''
    };
  }

  // Generic per-line field updater — used by Quantity, Rate, Discount, and
  // Tax so all four share the exact same update/validation path.
  /**
   * Sep 14, 2026: keep what is typed; settle it when the field is left.
   *
   * This used to validate every keystroke. Clearing Qty produced "", which
   * parses to NaN, so the change was refused and the field snapped straight
   * back to 1 — the 1 could never be deleted. Rate and Discount turned "" into
   * 0 on the spot, so their 0 could never be deleted either. Typing over a
   * value is how everyone edits a number, and it was impossible here.
   *
   * Now any in-progress entry is allowed (digits only for Qty; digits and one
   * decimal point for money), and handleNormalizeItemField below puts a blank
   * or invalid value right when the field loses focus. Also immutable now: the
   * old version edited the row objects inside state in place.
   */
  const handleUpdateItemField = (index, field, value) => {
    if (field === 'quantity' && !/^\d*$/.test(value)) return;
    // Dec 4, 2026: a price can carry up to 6 decimals (158.33333 x 240 = 38,000.00 — Zoho keeps the
    // rate as typed and rounds only the line total, see SO-70707); a discount stays at 2.
    if (field === 'rate' && !/^\d*\.?\d{0,6}$/.test(value)) return;
    if (field === 'discount' && !/^\d*\.?\d{0,2}$/.test(value)) return;
    // Sep 18, 2026: matches the backend's own cap (orders.controller.js).
    if (field === 'priceRemark' && value.length > 300) return;
    setItems((rows) => rows.map((row, i) => (i === index ? { ...row, [field]: value } : row)));
  };

  // A blank quantity becomes 1 and a blank rate or discount becomes 0 — the
  // same values the old handler forced, but only once the person has finished.
  const handleNormalizeItemField = (index, field) => {
    setItems((rows) => rows.map((row, i) => {
      if (i !== index) return row;
      if (field === 'quantity') {
        const q = parseInt(row.quantity, 10);
        return { ...row, quantity: Number.isFinite(q) && q >= 1 ? q : 1 };
      }
      const n = Number(row[field]);
      return { ...row, [field]: Number.isFinite(n) && n >= 0 ? n : 0 };
    }));
  };

  // Sep 18, 2026: tax is now editable for every item, not just one Zoho has
  // never priced — picking a preset here overrides taxPercent/taxLabel
  // directly (rather than leaving them at whatever the product mirrored),
  // which is what actually changes the line's amount and what gets sent —
  // see the payload mapping below.
  const handleTaxOptionChange = (index, value) => {
    const opt = getTaxOption(value);
    setItems((rows) => rows.map((row, i) => (i === index
      ? { ...row, taxOption: value, taxPercent: opt.percent, taxLabel: opt.label }
      : row)));
  };

  const handleRemoveItem = (index) => {
    setItems(items.filter((_, idx) => idx !== index));
  };

  // Sep 5, 2026: matches the backend's ALLOWED_TYPES in paymentProofStorage.js
  // — widened beyond photos/PDF so an 'other' attachment (a PO, a signed
  // contract) can be a Word or Excel file too.
  const PROOF_MAX_BYTES = 15 * 1024 * 1024;
  const PROOF_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,' +
    'application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,' +
    'application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  const NO_PROOF_REASONS = [
    { value: 'on_payment_terms',  label: 'Customer is on payment terms' },
    { value: 'payment_to_follow', label: 'Payment to follow' },
    { value: 'paid_no_slip',      label: 'Paid — no slip issued' },
    { value: 'other',             label: 'Other (explain below)' },
  ];

  // Sep 5, 2026: one handler for the "Take photo" / "Choose file" buttons
  // (mobile), the drag-and-drop zone (desktop), and any number of files —
  // each newly picked file is appended to the staged list, defaulted to
  // 'payment_proof' (the common case; the MedRep re-tags it with the
  // dropdown next to it if it's actually something else).
  //
  // Sep 5, 2026 (2): pulled out of the <input onChange> handler so the same
  // logic can run from a drop event too (FileList in both cases, but a drop
  // event has no `target` to clear).
  const processFiles = (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length) return;

    const accepted = [];
    for (const file of files) {
      if (file.size > PROOF_MAX_BYTES) {
        toast.error(`"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is 15 MB.`);
        continue;
      }
      // Nov 27, 2026: starts as "Other" — the MedRep picks what it is, or names it.
      accepted.push({ localId: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file, fileType: 'other', customName: '' });
    }
    if (!accepted.length) return;

    setStagedAttachments(prev => [...prev, ...accepted]);
    // A newly-staged proof retires whatever reason was given for not having
    // one — the reason and the file are mutually exclusive states, and the
    // reason only applies again if every proof-type file is removed.
    setNoProofReason('');
    setNoProofNote('');
  };

  const handleFilesSelected = (e) => {
    processFiles(e.target.files);
    e.target.value = ''; // so picking the same file twice still fires onChange
  };

  // Sep 5, 2026 (2): drag-and-drop for desktop — the click-to-choose
  // buttons stay as the mobile affordance (a touch screen has no drag
  // gesture between apps in the same way), this is the PC-only addition
  // sitting alongside them. `isDragActive` only drives the highlight style;
  // drop still goes through the same processFiles as every other path.
  const [isDragActive, setIsDragActive] = useState(false);
  const handleDragOver = (e) => {
    e.preventDefault();
    setIsDragActive(true);
  };
  const handleDragLeave = (e) => {
    e.preventDefault();
    setIsDragActive(false);
  };
  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragActive(false);
    processFiles(e.dataTransfer.files);
  };
  // Sep 18, 2026: paste (Ctrl+V) a copied image straight in, no click first
  // — see usePasteImage.js's header note for why this is window-level
  // rather than bound to the drop zone itself (which opens a file dialog on
  // click, and that stole the paste target every time). Only one of these
  // is ever on screen (this whole page IS the order form), so nothing else
  // is competing for the same paste.
  usePasteImage((file) => processFiles([file]));

  const handleRemoveAttachment = (localId) => {
    setStagedAttachments(prev => prev.filter(a => a.localId !== localId));
  };

  const handleAttachmentTypeChange = (localId, fileType) => {
    setStagedAttachments(prev => prev.map(a => (a.localId === localId ? { ...a, fileType } : a)));
  };
  // Nov 27, 2026: what an "Other" file is called (BIR 2303, LTO, …) — part of its uploaded name.
  const handleAttachmentNameChange = (localId, customName) => {
    setStagedAttachments(prev => prev.map(a => (a.localId === localId ? { ...a, customName } : a)));
  };

  /**
   * The three-step handshake, run once the order exists, for every staged
   * file in turn.
   *
   * Identical to PaymentProofPanel's: each file goes browser -> Supabase
   * directly against a signed URL, because Vercel caps request bodies at
   * 4.5 MB and a phone photo is routinely larger. Plain fetch, not `client`,
   * so our API baseURL and session JWT do not get attached to a Supabase URL.
   *
   * Sep 5, 2026: renamed from uploadPaymentProof (singular) — now uploads the
   * whole staged list against the generalized /attachments endpoints. Returns
   * the file names that failed, so the caller can tell the MedRep exactly
   * which ones to re-attach from the order's Attachments tab rather than a
   * blanket "something failed".
   */
  const uploadAttachments = async (order, attachments) => {
    const orderId = order.id;
    const failed = [];
    // Nov 27, 2026: proof_of_payment_<ref>.jpeg, <typed name>_<ref>.pdf … (utils/attachmentNames.js)
    const ref = orderRef(order);
    const keys = attachments.map((a) => ({ key: attachmentName(a.file, a.fileType, ref, { customName: a.customName }) }));
    const nums = numberDuplicates(keys);
    const named = attachments.map((a, i) => ({
      fileType: a.fileType,
      file: withName(a.file, attachmentName(a.file, a.fileType, ref, { customName: a.customName, n: nums[i] })),
    }));
    for (const { file, fileType } of named) {
      try {
        const { data: urlRes } = await client.post(`/api/orders/${orderId}/attachments/upload-url`, {
          contentType: file.type, fileName: file.name, fileSize: file.size, file_type: fileType,
        });
        const { signedUrl, storagePath } = urlRes.data;

        const put = await fetch(signedUrl, {
          method: 'PUT',
          headers: { 'content-type': file.type },
          body: file,
        });
        if (!put.ok) throw new Error(`Upload to storage failed (${put.status})`);

        await client.post(`/api/orders/${orderId}/attachments`, {
          storagePath, fileName: file.name, contentType: file.type, fileSize: file.size, file_type: fileType,
        });
      } catch (err) {
        console.error(`[ATTACHMENTS] upload failed for "${file.name}":`, err);
        failed.push(file.name);
      }
    }
    return failed;
  };

  // Step 3: Dynamic totals — Subtotal / Discount / Tax / Grand Total, each
  // summed from the per-line computation so the breakdown footer and the
  // Grand Total always agree with what each line actually shows.
  const lineAmounts = items.map((i) => computeLineAmounts(i, taxInclusive));
  const totals = lineAmounts.reduce(
    (acc, l) => ({
      subtotal: acc.subtotal + l.subtotal,
      discount: acc.discount + l.discount,
      tax: acc.tax + l.taxAmount,
      grandTotal: acc.grandTotal + l.amount
    }),
    { subtotal: 0, discount: 0, tax: 0, grandTotal: 0 }
  );
  const grandTotal = totals.grandTotal;

  const peso = (n) => `₱${Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // Form Validation — Source and Invoicing From are required on this form
  // (matching Zoho's own "Source *" field and the two-entity requirement)
  // but deliberately NOT enforced server-side beyond "must be a valid
  // value if present", so this stays a client-side UX guarantee rather
  // than breaking any other caller of POST /api/orders.
  //
  // Sep 23, 2026: was a single Boolean(...) ANDing every condition together —
  // correct for gating Submit, but told a MedRep only "something's missing",
  // never WHICH field. Rebuilt as a list of exactly what's still missing, in
  // the order the fields appear on the page, so the submit-blocked message
  // below can name them instead of reciting a hand-written (and by then
  // already stale) sentence. Every condition here is unchanged from before —
  // this only changes HOW each one is recorded, not what it checks.
  const missingFields = [];
  // "Another MedRep" with nobody chosen would silently fall back to the
  // rep's own account — right on screen, wrong person in Zoho.
  if (isRepChoosing && orderForMode === 'other' && !actingMedrepId) missingFields.push('MedRep (who this order is for)');
  if (papEffective && !papProgram) missingFields.push('Patient Assistance Program (which one)');
  // Nov 16, 2026 (Aaron): a PAP order needs its Guarantee Letter from PCSO, DSWD or the Office of the President.
  if (papEffective && !stagedTypes.has('gl')) missingFields.push('Guarantee Letter (GL) file (attach it below, tagged GL)');
  if (!customerId) missingFields.push('Customer');
  if (!deliveryAddress.trim()) missingFields.push('Delivery Address');
  // Sep 9, 2026: the Master Form's own required set. Same standing as Source
  // and Invoicing From below — a client-side UX guarantee, deliberately NOT
  // enforced by POST /api/orders, which would otherwise reject every other
  // caller of that endpoint including the test suite.
  if (!paymentTerms.trim()) missingFields.push('Payment Terms');
  // Oct 16, 2026: "Paid" is Finance's call; the server refuses it as well.
  else if (isPaidTerms(paymentTerms)) missingFields.push('Payment Terms (not "Paid"; Finance marks that)');
  if (!orderSource) missingFields.push('Source');
  if (!invoicingFrom) missingFields.push('Invoicing From');
  // Sep 23, 2026: Delivery Method — previously the only shipping-relevant
  // field on this form with no asterisk and no check, so an order could be
  // submitted with no indication of how it would actually be delivered.
  if (!deliveryMethod.trim()) missingFields.push('Delivery Method');
  if (!deliveryNotes.trim()) missingFields.push('Customer Remarks');
  if (!expectedShipmentDate) missingFields.push('Expected Shipment Date');
  // Sep 11, 2026: "Is the customer the doctor?" and Doctor Name are OPTIONAL
  // on an ordinary order. Most orders are not placed for a named doctor, and
  // making every rep answer a question that does not apply produces a filled
  // box rather than a fact.
  //
  // Sep 15, 2026: and on a hospital order too. Doctor Name, GL Number, the
  // receiver type and the four attachments (GL, Prescription, Proof of
  // Payment, Valid ID) used to be required there, and a MedRep without all
  // of them in hand could not place the order at all. Confirmed with the
  // business: still asked for — the checklist and the fields stay on screen
  // for a hospital customer — but none of them blocks submission. What is
  // missing can be attached later from the order's Attachments tab, and
  // Finance's panel still points out any hospital document not attached.
  if (items.length === 0) missingFields.push('At least one order item');
  else if (!items.every(i => i.productId && Number(i.quantity) > 0 && Number(i.rate) >= 0)) missingFields.push('Valid quantity & price on every item');
  // Sep 4, 2026: a proof of payment, or a reason there is none. Never neither,
  // so Finance always gets either evidence or an explanation rather than a
  // blank. Like Source and Invoicing From above, this is a client-side UX
  // guarantee — POST /api/orders still accepts an order without it, because
  // the proof itself uploads after create.
  // Sep 5, 2026: "a proof of payment" now means "at least one staged file
  // tagged payment_proof" — an 'other'-only staged list still needs a
  // reason, same as an empty one.
  // Sep 5, 2026 (2): management is exempt from this entirely — the "no
  // proof, say why" field is not shown to them at all (see isBackOffice
  // below and the Field it gates), so there is nothing here for them to
  // fill in and this requirement must not block their submission.
  // Sep 15, 2026: a hospital order used to be exempt here because it required
  // a Proof of Payment outright among its four attachments. Now that those
  // are optional, it follows the same rule as every other order: a proof,
  // or the reason there is none.
  if (!isBackOffice && !hasStagedProof &&
      !(Boolean(noProofReason) && (noProofReason !== 'other' || Boolean(noProofNote.trim())))) {
    missingFields.push('Proof of Payment (or a reason if none)');
  }
  // Sep 29, 2026: Rx-required channels must either attach a prescription or
  // say why they haven't. HOS is "sometimes" — nudge only, no hard block.
  if (!isBackOffice && !hasStagedRx && RX_REQUIRED_CHANNELS.includes(effectiveDivision) && !noRxReason.trim()) {
    missingFields.push('Prescription (or a reason if none — Pharmacy will follow up)');
  }
  // Sep 5, 2026 (4): management picking a MedRep here used to be
  // required (see the Sep 5 removal note on resolveOrderMedrep on the
  // backend) — it's optional again now that Division/Salesperson can be
  // typed manually instead, so there is no client-side requirement left
  // to enforce here.

  const isFormValid = missingFields.length === 0;

  // Step 3: [TEST MODE: Auto-Fill] Logic
  //
  // Aug 30, 2026: with the dropdown (and the server-side gate) currently
  // restricted to TEST-CUSTOMER_1 only, `customers.find(c => c.type ===
  // 'credit')` always resolves to that one customer — so this button now
  // reproduces the exact configuration that's been verified end-to-end to
  // reach Zoho as a real Draft Sales Order (see LiveZohoAdapter's
  // TEST | MEDREP salesperson stamp): Lalamove delivery, Dr. Test,
  // "Patient order referred by doctor" source, invoiced from 2mg
  // Incorporated, one line of HydroxyGet 500 at the same qty/rate used in
  // that verified test. Receiver Name/Contact No. are left to
  // handleCustomerChange below, which already pulls them from the
  // customer's own Zoho contact person — no need to hardcode those here.
  // Oct 8, 2026: the proof-of-payment and prescription questions became required after
  // these fills were written, so a filled form still could not be submitted. Answered
  // here with "no file, here is why"; attach real files instead to test uploads.
  const fillTestReasons = () => {
    setNoProofReason('payment_to_follow');
    setNoProofNote('');
    setNoRxReason('Test order — Pharmacy will follow up.');
  };

  const handleAutoFillCredit = () => {
    if (!customers.length || !products.length) {
      toast.error('Master data is still loading from server...');
      return;
    }

    const creditCust = customers.find(c => c.type === 'credit') || customers[0];
    handleCustomerChange(creditCust);
    setDeliveryAddress(creditCust.address || "St. Luke's Medical Center - 279 E Rodriguez Sr. Ave, Quezon City");
    setDeliveryNotes('Auto-filled test order — no special handling instructions.');
    setDeliveryMethod('Lalamove');
    setIsDoctor('no');
    setDoctorName('Dr. Test');
    setOrderSource('Patient order referred by doctor');
    setInvoicingFrom('2mg Incorporated');
    setTermsAndConditions('');
    // Sep 9, 2026: the Master Form's own required fields, so this button still
    // produces a form that can actually be submitted.
    setPaymentTerms('30 days');
    setExpectedShipmentDate(new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10));

    const testProduct = products.find(p => p.sku === 'GM-4533')
      || products.find(p => /hydroxyget/i.test(p.name || ''))
      || products[0];

    const sampleItems = testProduct ? [{
      productId: testProduct.id, name: testProduct.name, sku: testProduct.sku,
      rate: 31.25, unit: testProduct.unit || 'pcs',
      quantity: 100, discount: 0, taxOption: 'none'
    }] : [];

    setItems(sampleItems);
    fillTestReasons();
    toast.success(`⚡ Auto-filled Credit Order (${creditCust.name})`, { icon: '🚀', duration: 3000 });
  };

  const handleAutoFillDirect = () => {
    if (!customers.length || !products.length) {
      toast.error('Master data is still loading from server...');
      return;
    }

    const directCust = customers.find(c => c.type === 'direct') || customers[customers.length - 1];
    handleCustomerChange(directCust);
    setDeliveryAddress(directCust.address || "Unit 402, Greenhills Tower, San Juan, Metro Manila");
    setDeliveryNotes('Direct Patient Order. Advance payment verification required before dispatch.');
    setDeliveryMethod('Grab Express');
    setIsDoctor('no');
    setDoctorName('Dr. Test');
    setOrderSource('Patient order referred by patient');
    setInvoicingFrom('2mg Incorporated');
    setTermsAndConditions('Full payment required prior to dispatch.');
    // See the note on the credit auto-fill above.
    setPaymentTerms('30 days');
    setExpectedShipmentDate(new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10));

    const sampleItems = [];
    if (products.length >= 1) {
      sampleItems.push({
        productId: products[0].id, name: products[0].name, sku: products[0].sku,
        rate: Number(products[0].unit_price || 0), unit: products[0].unit || 'box',
        quantity: 5, discount: 0, taxOption: 'none'
      });
    }
    if (products.length >= 2) {
      sampleItems.push({
        productId: products[1].id, name: products[1].name, sku: products[1].sku,
        rate: Number(products[1].unit_price || 0), unit: products[1].unit || 'box',
        quantity: 2, discount: 0, taxOption: 'none'
      });
    }

    setItems(sampleItems);
    fillTestReasons();
    toast.success(`⚡ Auto-filled Direct Order (${directCust.name})`, { icon: '💳', duration: 3000 });
  };

  // Step 3: Submit via React Query useMutation
  const mutation = useMutation({
    mutationFn: async () => {
      // Nov 27, 2026: every "Other" attachment needs a name (it becomes the file name in Zoho).
      const unnamed = stagedAttachments.filter((a) => a.fileType === 'other' && !cleanFileBase(a.customName));
      if (unnamed.length) {
        const err = new Error(`Name the "Other" attachment${unnamed.length > 1 ? 's' : ''} (e.g. BIR 2303), or choose what ${unnamed.length > 1 ? 'they are' : 'it is'}: ${unnamed.map((a) => a.file.name).join(', ')}`);
        err.isLocal = true;
        throw err;
      }
      // POST /api/orders (no `status: 'draft'` override) already runs the
      // full workflow gate in one call: it generates the Getmeds Order ID,
      // creates the Zoho Sales Order, and sets the final status
      // (ready_for_dispatch for credit / waiting_for_payment for direct) —
      // see orders.controller.js `create`. A second call to
      // POST /api/orders/:id/submit used to follow this, but `submit` only
      // accepts orders still in `draft` status; since this order is never
      // left in `draft`, that second call always failed with a 409 and
      // surfaced a false "Failed to submit order" error even though the
      // order had already been created successfully. Removed — this single
      // call is now the complete, correct submission.
      const createRes = await client.post('/api/orders', {
        customer_id: parseInt(customerId),
        items: items.map(i => ({
          product_id: parseInt(i.productId),
          quantity: parseInt(i.quantity),
          rate: Number(i.rate),
          discount: Number(i.discount || 0),
          tax_percent: i.taxPercent != null ? Number(i.taxPercent) : getTaxOption(i.taxOption).percent,
          tax_label: i.taxLabel != null ? i.taxLabel : getTaxOption(i.taxOption).label,
          // Sep 18, 2026: why this line is priced this way — Management and
          // Finance see it wherever they review the order's items.
          price_remark: (i.priceRemark || '').trim() || null,
          // Sep 22, 2026: a line explicitly set to the OTHER Invoicing From
          // entity — this is what turns the order into a split-invoicing
          // one (two Zoho Sales Orders instead of one). Blank/unset means
          // "follow the order", every item's default.
          invoicing_from: i.invoicingFrom || null
        })),
        // Sep 14, 2026: the order's tax preference. The server recomputes every
        // line under it, so this is what decides the stored total.
        is_inclusive_tax: taxInclusive,
        delivery_address: deliveryAddress,
        delivery_notes: deliveryNotes,
        customer_type: customerType,
        // Optional intake fields — see IntakeRow-era comment history in
        // orders.controller.js. Blank strings are normalized to NULL
        // server-side.
        // Sep 9, 2026: `effectiveDoctorName`, not `doctorName` — when the
        // customer IS the doctor their own name is the answer, and sending the
        // empty typed field would record no doctor at all on exactly the
        // orders that most clearly have one.
        doctor_name: effectiveDoctorName,
        receiver_name: receiverName,
        receiver_contact_no: receiverContactNo,
        // ── Sep 9, 2026: Master Form fields ──────────────────────────────────
        expected_shipment_date: expectedShipmentDate || null,
        is_doctor: isDoctor === 'yes' ? true : isDoctor === 'no' ? false : null,
        // Written through to the customer record and to Zoho's cf_tin
        // (best-effort) before the Sales Order is created — see
        // orders.controller.js. Sent on every order, and a no-op server-side
        // when unchanged.
        customer_tin: customerTin.trim() || null,
        // Hospital-only fields, and only sent for a hospital order: a GL
        // Number left over in state from a customer the MedRep then changed
        // away from must not ride along on an ordinary order.
        gl_number: isHospitalOrder ? (glNumber.trim() || null) : null,
        receiver_type: isHospitalOrder ? (receiverType || null) : null,
        order_source: orderSource,
        delivery_method: deliveryMethod,
        terms: termsAndConditions,
        payment_terms: paymentTerms,
        invoicing_from: invoicingFrom,
        // Sep 5, 2026 (3): editable per order now — see subDivisionInput
        // above. Blank is treated the same as "not sent" server-side
        // (orders.controller.js falls back to the account default), so
        // there is no separate "clear it" affordance needed here.
        sub_division: subDivisionInput,
        headquarter: headquarterInput.trim(),
        ...(papEffective && papProgram ? { pap_program: papProgram } : {}),
        // Only ever sent when no proof-type file was staged — staging one
        // clears these (see handleFilesSelected).
        no_payment_proof_reason: hasStagedProof ? null : (noProofReason || null),
        no_payment_proof_note: hasStagedProof ? null : (noProofNote.trim() || null),
        // Sep 29, 2026: cleared when the MedRep has staged a prescription.
        no_rx_reason: hasStagedRx ? null : (noRxReason.trim() || null),
        // Sep 18, 2026: only meaningful when an item was actually flagged —
        // the server recomputes that itself and ignores this otherwise, so
        // it's harmless to always send whatever is in state.
        stock_warning_note: stockWarningNote.trim() || null,
        // Sep 2, 2026: only ever sent when the server said the picker is
        // allowed AND one was chosen. The server ignores it otherwise, so
        // this is belt-and-braces rather than the control itself.
        // effectiveMedrepId, not actingMedrepId: a rep who picked a colleague
        // and then switched back to "Myself" must not still send them. The
        // toggle clears it too, so this is the second of two guards rather
        // than the only one.
        ...(canPickMedrep && effectiveMedrepId ? { medrep_id: parseInt(effectiveMedrepId) } : {}),
        // Sep 5, 2026 (4): Division/Salesperson manual override — only ever
        // sent by Management (the backend independently ignores these two
        // from anyone else, same belt-and-braces reasoning as medrep_id
        // above). Blank is treated the same as "not sent" server-side, so
        // there's no separate "clear it" affordance needed here either.
        // A MedRep's Division is sent only when they changed it from their account's.
        ...(divisionOverride.trim() && (isBackOffice || divisionOverride.trim() !== myDivision) ? { division: divisionOverride.trim() } : {}),
        ...(isBackOffice && salespersonOverride.trim() ? { salesperson: salespersonOverride.trim() } : {}),
        // Sep 11, 2026: the Zoho Salesperson the form is showing — box 1.
        //
        // This used to send `ownSalespersonChoice`, the old dropdown over the
        // rep's OWN Salespersons. Once box 1 became a picker over Zoho's whole
        // list, that left the field on screen and the value sent as two
        // different things: a rep could choose "HOS | PASAY", submit, and have
        // the order filed under their primary instead, with nothing to show
        // the pick had been ignored.
        //
        // `mySalesperson` is the one the rest of the form displays, so sending
        // it is what keeps the screen and the Sales Order in agreement.
        ...(!isBackOffice && mySalesperson ? { salesperson: mySalesperson } : {})
      });
      const order = createRes.data.data.order;

      // After the order exists, not before — see uploadAttachments. Deliberately
      // NOT allowed to fail the mutation: the order is already created and
      // synced to Zoho by this point, so throwing here would show "order
      // failed" for an order that exists. Each file is recoverable from the
      // order's Attachments tab; a phantom failure is not.
      let failedAttachments = [];
      if (stagedAttachments.length) {
        failedAttachments = await uploadAttachments(order, stagedAttachments);
      }
      return { ...order, _failedAttachments: failedAttachments };
    },
    onSuccess: (order) => {
      orderDraft.clear(); // Dec 4, 2026: the order exists; its unfinished entries are no longer needed
      // Invalidate queries so dashboards & orders lists refresh instantly
      qc.invalidateQueries({ queryKey: ['orders'] });
      qc.invalidateQueries({ queryKey: ['my-orders'] });
      qc.invalidateQueries({ queryKey: ['medrep-orders'] });
      qc.invalidateQueries({ queryKey: ['management-orders'] });
      qc.invalidateQueries({ queryKey: ['management-summary'] });

      setIsReviewOpen(false);
      setSubmittedOrder(order);

      if (order._failedAttachments?.length) {
        toast.error(
          `Order ${order.getmeds_order_id} was created, but ${order._failedAttachments.length > 1 ? 'these files' : 'this file'} ` +
            `did not upload: ${order._failedAttachments.join(', ')}. Open the order and attach ${order._failedAttachments.length > 1 ? 'them' : 'it'} from the Attachments tab.`,
          { duration: 9000 }
        );
      }

      toast.success(
        `Order ${order.getmeds_order_id} created successfully!`,
        {
          style: {
            background: '#61A644',
            color: '#FFFFFF',
            fontWeight: 'bold',
          },
          icon: '✅',
          duration: 4000,
        }
      );

      if (onSuccess) {
        onSuccess(order);
      }
    },
    onError: (err) => {
      toast.error(err.response?.data?.error?.message || (err.isLocal ? err.message : 'Failed to submit order'), { duration: err.isLocal ? 8000 : 4000 });
    }
  });

  const handleOpenReview = (e) => {
    e.preventDefault();
    if (!isFormValid) {
      toast.error('Please fill in all mandatory fields (marked *)');
      return;
    }
    // Sep 18, 2026: an item Dispatch flagged is stopped here, before the
    // review modal — not a second check inside it, so "Back to Edit" from
    // the review modal can never re-open Confirm & Submit and skip past this.
    if (stockWarningPending) {
      setStockWarningOpen(true);
      return;
    }
    setIsReviewOpen(true);
  };

  const handleStockWarningProceed = (note) => {
    setStockWarningNote(note);
    setAcknowledgedFor(flaggedIdsKey);
    setStockWarningOpen(false);
    setIsReviewOpen(true);
  };

  // Any optional field the MedRep actually filled in — shown in the review
  // modal so it's double-checked before submission, same as every other
  // field on the form.
  const filledIntakeDetails = [
    { label: 'Delivery Method', value: deliveryMethod },
    { label: 'Payment Terms', value: paymentTerms },
    // Sep 9, 2026: the Master Form fields, shown on the review screen for the
    // same reason every other field is — a value that is never read back
    // before submission is a value nobody checks.
    { label: 'Expected Shipment', value: expectedShipmentDate },
    { label: 'Doctor', value: effectiveDoctorName },
    { label: 'Customer is the doctor', value: isDoctor === 'yes' ? 'Yes' : isDoctor === 'no' ? 'No' : '' },
    { label: 'TIN', value: customerTin },
    // Hospital-only, and only when it applies — an empty "GL Number: —" row on
    // every ordinary order is noise that trains people to skip this list.
    ...(isHospitalOrder
      ? [
          { label: 'GL Number', value: glNumber },
          {
            label: 'Receiver Type',
            value: (RECEIVER_TYPES.find(r => r.value === receiverType) || {}).label || ''
          }
        ]
      : []),
    { label: 'Receiver', value: receiverName },
    { label: 'Contact No.', value: receiverContactNo },
    { label: 'Customer Remarks', value: deliveryNotes },
    { label: 'Terms & Conditions', value: termsAndConditions }
  ].filter(f => f.value && String(f.value).trim());

  return (
    <div className="space-y-6">
      {/* Top Controls Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-ink-primary">Create New Order</h1>
          <p className="text-sm text-ink-secondary mt-1">
            Initiate a new sales requisition for customer verification and fulfillment.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Oct 8, 2026: also shown under the local `npm run dev` server (import.meta.env.DEV),
              for mock testing. The production build on Vercel has neither, so live never shows them. */}
          {(import.meta.env.DEV || import.meta.env.VITE_TEST_MODE === 'true') && (
            <>
              {/* Auto-Fill Credit Button */}
              <button
                type="button"
                onClick={handleAutoFillCredit}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-getmeds-blue/15 text-getmeds-blue-dark border border-getmeds-blue/30 hover:bg-getmeds-blue/25 transition-colors shadow-2xs cursor-pointer"
                title="Auto-fill sample order for Institutional Credit customer (bypasses payment queue)"
              >
                <Sparkles size={13} className="text-getmeds-blue" />
                <span>[Auto-Fill: Credit]</span>
              </button>

              {/* Auto-Fill Direct Button */}
              <button
                type="button"
                onClick={handleAutoFillDirect}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-amber-100 text-amber-900 border border-amber-300 hover:bg-amber-200 transition-colors shadow-2xs cursor-pointer"
                title="Auto-fill sample order for Direct Patient customer (routes to finance queue)"
              >
                <Sparkles size={13} className="text-amber-700" />
                <span>[Auto-Fill: Direct]</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={onCancel || (() => navigate('/orders'))}
            className="inline-flex items-center gap-1 px-3.5 py-2 border border-slate-200 rounded-lg text-xs font-semibold text-ink-secondary bg-white hover:bg-surface hover:text-ink-primary transition-colors shadow-2xs"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> Back
          </button>
        </div>
      </div>

      <DraftBanner draft={orderDraft} />

      {/* Main Crisp Card White Container */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-visible">
        <form onSubmit={handleOpenReview} className="divide-y divide-slate-100">

          {/* ── SECTION 1: GENERAL MEDREP ──────────────────────────────────
              Sep 9, 2026: split out of what used to be one "1. Order Details"
              section holding everything.

              What belongs here is exactly what a MedRep does NOT fill in:
              Salesperson, Division and Sub-division come from the ordering
              account, and the MedRep picker above them is the control that
              decides WHICH account that is. Grouping them separates "who is
              this order from" from "what is being ordered and for whom",
              which is the order the form is now read in. */}
          <div className="p-4 sm:p-6 lg:p-8 space-y-5">
            <div className="flex items-center gap-2.5 pb-2 border-b border-slate-100">
              <div className="w-7 h-7 rounded-md bg-getmeds-blue/15 flex items-center justify-center text-getmeds-blue">
                <UserRound size={16} />
              </div>
              <h2 className="text-base font-bold text-ink-primary">1. General MedRep</h2>
            </div>

            {/* Sep 2, 2026: originally TEST_MODE + admin only.
                Sep 5, 2026: also shown to management for the real (non-test)
                pilot — see isBackOffice above and resolveOrderMedrep on
                the backend. Sits directly over the Salesperson field because
                that is what it changes.
                Sep 5, 2026 (4): no longer required for management — picking
                a MedRep here, and the Division/Salesperson fields below,
                are now three independently optional ways to say who/what
                this order is for. Leaving all three blank simply attributes
                the order to the back-office account with no Division/
                Salesperson, exactly as it would for any other role with
                nothing set on their account.
                Sep 9, 2026: the second, amber "Test Mode only — raise this
                order as the seeded MedRep account" variant of this block is
                gone. It existed for admin, who could only reach this picker
                in TEST_MODE; admin now has the same access management does in
                normal mode, so `canPickMedrep` and `isBackOffice` are true for
                exactly the same people and that branch could no longer
                render. Kept as one styling, rather than a condition that
                always takes the same side. */}
            {canPickMedrep && !isRepChoosing && (
              <div className="rounded-lg border border-getmeds-blue/30 bg-getmeds-blue/5 px-4 py-3 flex items-start gap-3">
                <FlaskConical size={16} className="shrink-0 mt-0.5 text-getmeds-blue-dark" />
                <div className="flex-1 min-w-0">
                  <label className="block text-xs font-bold uppercase tracking-wide mb-1.5 text-getmeds-blue-dark">
                    Create this order for
                  </label>
                  <select
                    value={actingMedrepId}
                    onChange={e => setActingMedrepId(e.target.value)}
                    className={inputClass}
                  >
                    <option value="">— Select a MedRep (optional) —</option>
                    {medrepOptions.map(m => (
                      <option key={m.id} value={m.id}>
                        {(m.display_name || m.name)}
                        {m.salesperson ? ` — ${m.salesperson}` : ' — no Salesperson set'}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] mt-1.5 text-getmeds-blue-dark/80">
                    Optional. Picking a MedRep attributes the order to them and carries their Salesperson to Zoho.
                    Leave it blank to set Division and/or Salesperson manually below instead — the audit trail
                    always records that you created it.
                  </p>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <Field label="Sales Order Date">
                <span className={readOnlyPillClass}>
                  <CalendarDays size={14} className="text-ink-secondary shrink-0" />
                  {todayLabel}
                </span>
              </Field>

              {/* Sep 7, 2026 (4): read-only, auto-filled with whoever is
                  logged in — the same account "Create this order for" above
                  already attributes the order to in the audit trail (see
                  orders.controller.js's onBehalfOf note, "[Admin] created an
                  order for [MedRep]"). Shown next to Salesperson deliberately:
                  Admin (who raised this) and Salesperson (the MedRep it's
                  actually for, sent to Zoho) are two different things, and
                  this account is never itself a candidate for the
                  Salesperson field below — see mySalesperson above. */}
              {canPickMedrep && (
                <Field label="Admin" help="Automatically the account you're logged in as — not sent to Zoho.">
                  <span className={readOnlyPillClass}>
                    <ShieldCheck size={14} className="text-getmeds-blue-dark shrink-0" />
                    {user?.name || 'You'}
                  </span>
                </Field>
              )}

              {/* Sep 5, 2026 (4): editable for Management only — a typed
                  value overrides whatever the picked MedRep's account (or
                  Management's own account) would otherwise send. Still a
                  read-only mirror for a MedRep, exactly as before: their own
                  Salesperson always comes straight from their account.
                  Suggestions are Zoho's own known Salesperson names
                  (salespersonSuggestions above) — the field still accepts
                  anything typed, but create() rejects a name Zoho doesn't
                  recognize, same "type anything, but here's what's real"
                  pattern as Delivery Method/Payment Terms, with the
                  difference that this one IS actually checked. */}
              {/* BOX 2 — the ACCOUNT this order belongs to.
                  Sep 11, 2026. Not a Zoho name: a person in THIS system, who
                  can log in and own an order. For a rep raising their own it
                  is themselves and needs no picking; raising one for a
                  colleague, it is searchable over accounts by name or email.
               */}
              <Field
                label={isRepChoosing ? 'MedRep (account)' : 'Salesperson'}
                required
                help={
                  isRepChoosing
                    ? orderForMode === 'other'
                      ? 'Search by name or email. Only people with an account here can be given an order.'
                      : 'Your own account — this order is attributed to you.'
                    : isBackOffice
                      ? 'Optional — must match a Salesperson Zoho already has. Blank falls back to the picked MedRep\'s own Salesperson, if any.'
                      : myOwnSalespersons.length > 1
                        ? 'You cover several Salespersons — pick the one this order is for.'
                        : mySalesperson
                          ? 'From your account — sent as the Salesperson on the Zoho Sales Order.'
                          : 'Not set on your account — ask an administrator to assign one.'
                }
              >
                {isRepChoosing ? (
                  orderForMode === 'other' ? (
                    <>
                      <MedrepAccountCombo
                        accounts={colleagueAccounts}
                        value={actingMedrepId}
                        onSelect={setActingMedrepId}
                        placeholder="Search MedReps by name or email…"
                      />
                      {/* Only while box 1 is ALSO empty. Warning that the
                          account has none while the rep has already picked one
                          above tells them to do something they have done. */}
                      {actingMedrep && !actingMedrep.salesperson && !zohoSalespersonChoice && (
                        <p className="text-[11px] mt-1 text-amber-800">
                          {(actingMedrep.display_name || actingMedrep.name)} has no Zoho Salesperson
                          on their account — pick one above before submitting.
                        </p>
                      )}
                    </>
                  ) : (
                    <span className={readOnlyPillClass}>
                      <UserRound size={14} className="text-ink-secondary shrink-0" />
                      <span>{user?.display_name || user?.name}</span>
                    </span>
                  )
                ) : isBackOffice ? (
                  <SuggestField
                    value={salespersonOverride}
                    onChange={setSalespersonOverride}
                    suggestions={salespersonSuggestions}
                    placeholder="Type or pick a Salesperson"
                  />
                ) : myOwnSalespersons.length > 1 ? (
                  <select
                    className={inputClass}
                    value={ownSalespersonChoice || mySalesperson}
                    onChange={(e) => setOwnSalespersonChoice(e.target.value)}
                  >
                    {myOwnSalespersons.map((s) => (
                      <option key={s.salesperson} value={s.salesperson}>
                        {s.salesperson}{s.is_primary ? ' (primary)' : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className={readOnlyPillClass}>
                    <UserRound size={14} className="text-ink-secondary shrink-0" />
                    <span className={mySalesperson ? '' : 'text-ink-secondary'}>
                      {displaySalesPerson}
                    </span>
                  </span>
                )}
              </Field>

              {/* Sep 2, 2026: read-only for a MedRep — Division comes from
                  their account, not this form, because it also drives their
                  Salesperson, and changing it here without changing the
                  account would let the two disagree.
                  Sep 5, 2026 (4): editable for Management, as one of the 15
                  DIVISIONS above (never free text — same enum Profile
                  Settings and Create account enforce), since a Management account
                  typically has no Division of its own to show. Picking one
                  here also drives the Sub-division list right below. */}
              <Field
                label="Division"
                required
                help={
                  isBackOffice
                    ? 'Optional — sent as Division on the Zoho Sales Order. Blank falls back to the picked MedRep\'s own Division, if any.'
                    : myDivision ? 'Filled from your account — you can change it for this order. Sent as Division on the Zoho Sales Order.' : 'Not set on your account — pick one for this order.'
                }
              >
                <select
                  className={inputClass}
                  value={divisionOverride}
                  onChange={(e) => setDivisionOverride(e.target.value)}
                >
                  <option value="">-- Not set --</option>
                  {/* An account's own value that is no longer in the list stays selectable. */}
                  {myDivision && !DIVISIONS.includes(myDivision) && <option value={myDivision}>{myDivision}</option>}
                  {DIVISIONS.map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </Field>

              {/* Sep 5, 2026 (3): Sub-division, unlike Division above, is
                  editable on THIS order — any medrep or management raising
                  an order can set it here, defaulting to the account's own
                  value (see subDivisionInput above). A fixed dropdown when
                  the ordering MedRep's Division has a defined list
                  (SUB_DIVISIONS_BY_DIVISION), otherwise free text — same
                  fallback Profile Settings uses. */}
              <Field
                label="Sub-division"
                help={
                  subDivisionOptions
                    ? `Sent as Sub-division on the Zoho Sales Order — one of ${effectiveDivision}'s branches.`
                    : 'Sent as Sub-division on the Zoho Sales Order. Optional — blank is not sent.'
                }
              >
                {rule?.sub ? (
                  <span className={readOnlyPillClass}>
                    <Building2 size={14} className="text-ink-secondary shrink-0" />
                    {rule.sub}
                  </span>
                ) : (rule?.subOptions || subDivisionOptions) ? (
                  <select
                    className={inputClass}
                    value={subDivisionInput}
                    onChange={(e) => setSubDivisionInput(e.target.value)}
                  >
                    <option value="">-- Select sub-division --</option>
                    {(rule?.subOptions || subDivisionOptions).map((sd) => (
                      <option key={sd} value={sd}>{sd}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    className={inputClass}
                    placeholder="Enter sub-division"
                    value={subDivisionInput}
                    onChange={(e) => setSubDivisionInput(e.target.value)}
                  />
                )}
              </Field>

              <Field
                label="Headquarter"
                help="Sent as Headquarter on the Zoho Sales Order. Optional — blank is not sent."
              >
                <input
                  type="text"
                  className={inputClass}
                  placeholder="Enter headquarter"
                  list={rule?.hqOptions ? 'hq-options' : undefined}
                  value={headquarterInput}
                  onChange={(e) => setHeadquarterInput(e.target.value)}
                />
                {rule?.hqOptions && (
                  <datalist id="hq-options">
                    {rule.hqOptions.map((h) => <option key={h} value={h} />)}
                  </datalist>
                )}
              </Field>

              {/* Oct 2, 2026: a Patient Assistance Program order (DSWD, PCSO,
                  Office of the President…) is filed as Telesales / Telesales. */}
              {PAP_DIVISIONS.includes(effectiveDivision) && (
                <div className="sm:col-span-2 lg:col-span-3 flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-surface px-3 py-2.5">
                  <label className="inline-flex items-center gap-2 text-sm font-medium text-ink-primary">
                    <input
                      type="checkbox"
                      checked={papOn}
                      onChange={(e) => { setPapOn(e.target.checked); if (!e.target.checked) setPapProgram(''); }}
                    />
                    This order is from a Patient Assistance Program
                  </label>
                  {papOn && (
                    <select className={`${inputClass} max-w-xs`} value={papProgram} onChange={(e) => setPapProgram(e.target.value)}>
                      <option value="">-- Which program? --</option>
                      {PAP_PROGRAMS.map((p) => <option key={p} value={p}>{p}</option>)}
                    </select>
                  )}
                  {papEffective && <span className="text-[11px] text-ink-secondary">Sub-division and Headquarter are set to Telesales.</span>}
                  {papEffective && (
                    <span className={`basis-full text-[11.5px] font-semibold ${stagedTypes.has('gl') ? 'text-pharmacy-green-dark' : 'text-amber-800'}`}>
                      {stagedTypes.has('gl')
                        ? 'Guarantee Letter (GL) attached.'
                        : 'Attach the Guarantee Letter (GL) under "Attach File(s)" below and tag it Guarantee Letter (GL). Required for a PAP order.'}
                    </span>
                  )}
                </div>
              )}

            </div>

            {/* BOX 1 — the ZOHO Salesperson.
                Sep 11, 2026. This is the name that goes on the Zoho Sales
                Order, and it is editable whichever mode the rep chose: raising
                an order for yourself does not mean you only ever cover one
                Salesperson, and raising one for a colleague does not mean
                theirs is the right pick either.
                Sourced from Zoho's own list — see salespersonSuggestions. It
                is NOT the account below; the two do not correspond one to one.
             */}
            {isRepChoosing && (
              <div className="rounded-lg border border-getmeds-blue/30 bg-getmeds-blue/5 px-4 py-3">
                <div className="flex items-center justify-between gap-3 mb-2">
                  <label className="block text-xs font-bold uppercase tracking-wide text-getmeds-blue-dark">
                    Zoho Salesperson
                  </label>
                  {onChangeOrderOwner && (
                    <button
                      type="button"
                      onClick={onChangeOrderOwner}
                      className="shrink-0 text-xs font-semibold text-getmeds-blue hover:text-getmeds-blue-dark"
                    >
                      Change who this is for
                    </button>
                  )}
                </div>

                {/* ONLY the owner's Salespersons.
                    Sep 11, 2026: it briefly offered all 198 from Zoho, which
                    was worse than useless — the server accepts only the ones
                    on the account this order belongs to
                    (salespersonService.resolveForUser), so 197 of them were
                    choices that would come back as a 400. A picker whose
                    options are mostly invalid teaches people to distrust it. */}
                {ownerSalespersons.length ? (
                  <>
                    <ZohoSalespersonCombo
                      names={ownerSalespersons}
                      preferred={actingMedrep ? (actingMedrep.salespersons || []).map((x) => x.salesperson).filter(Boolean) : []}
                      value={zohoSalespersonChoice}
                      onSelect={setZohoSalespersonChoice}
                    />
                    <p className="text-[11px] mt-1.5 text-getmeds-blue-dark/80">
                      Sent as the Salesperson on the Zoho Sales Order.
                      {actingMedrep
                        ? ` Pick ${ownerOwnerLabel}'s, or one of your own.`
                        : (ownerSalespersons.length > 1
                          ? ` ${ownerOwnerLabel} covers ${ownerSalespersons.length} — pick the one this order is for.`
                          : '')}
                    </p>
                  </>
                ) : (
                  /* No list to pick from. Said here rather than discovered as
                     a 400 at submit, and it names the fix. */
                  <p className="text-[12px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
                    {ownerOwnerLabel} has no Zoho Salesperson assigned, so this order cannot be
                    submitted yet. An admin assigns one on the Users page.
                  </p>
                )}
              </div>
            )}

          </div>

          {/* ── SECTION 2: CUSTOMER DETAILS ────────────────────────────────
              Everything about who the order is FOR and where it goes, in the
              order the Master Form specifies: name, shipment, payment terms,
              source, doctor, invoicing entity, remarks, expected shipment. */}
          <div className="p-4 sm:p-6 lg:p-8 space-y-5 border-t border-slate-100">
            <div className="flex items-center gap-2.5 pb-2 border-b border-slate-100">
              <div className="w-7 h-7 rounded-md bg-getmeds-blue/15 flex items-center justify-center text-getmeds-blue">
                <Building2 size={16} />
              </div>
              <h2 className="text-base font-bold text-ink-primary">2. Customer Details</h2>
            </div>

            <Field label="Customer Name" required>
              <CustomerAutocomplete
                selected={selectedCustomer}
                onSelect={handleCustomerChange}
                onClear={handleCustomerClear}
                includeInactive={showInactiveCustomers}
              />
              {selectedCustomer && (
                <p className="text-[11px] text-ink-secondary mt-1">
                  {customerType === 'credit'
                    ? 'Institutional terms — bypasses upfront payment, routes to Dispatch.'
                    : 'Direct patient — requires Finance payment verification before picking.'}
                </p>
              )}
              {/* Only offered when there is actually something behind it —
                  a checkbox that reveals nothing is worse than no checkbox. */}
              {(inactiveCustomerCount > 0 || showInactiveCustomers) && (
                <label className="mt-1.5 inline-flex items-center gap-1.5 text-[11px] text-ink-secondary cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={showInactiveCustomers}
                    onChange={(e) => setShowInactiveCustomers(e.target.checked)}
                    className="rounded border-slate-300 text-getmeds-blue focus:ring-getmeds-blue"
                  />
                  Show inactive clients
                  {inactiveCustomerCount > 0 && ` (${inactiveCustomerCount})`}
                  <span className="text-ink-secondary/70">— listed for reference, cannot be ordered for</span>
                </label>
              )}

              {isHospitalOrder && (
                <p className="mt-2 inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-indigo-50 text-indigo-800 border border-indigo-200 text-[11px] font-semibold">
                  🏥 Hospital order — Doctor Name, GL Number, receiver type and four attachments are requested below (optional).
                </p>
              )}

              {/* Sep 11, 2026: an UNCLASSIFIED customer, said out loud.
                  `category` means "hospital order rules apply" — it is what
                  turns on the GL Number, the receiver type and the four
                  attachments. Every one of the 95,063 customers in this
                  database is currently NULL, so that rule has never fired for
                  anybody, and the way it fails is silent: the controls are
                  simply absent and the order submits looking complete.
                  A visible line is the difference between a control somebody
                  decided to skip and one nobody knew existed. */}
              {selectedCustomer && !String(selectedCustomer.category || '').trim() && (
                <p className="mt-2 inline-flex items-start gap-1.5 px-2 py-1 rounded-md bg-amber-50 text-amber-900 border border-amber-200 text-[11px]">
                  <span>
                    This customer is not classified, so hospital rules are{' '}
                    <strong>not</strong> applied. If this is a hospital order, set them to Hospital in
                    the Clients Directory first — otherwise GL Number and the four attachments will
                    not be asked for.
                  </span>
                </p>
              )}
            </Field>

            {/* Sep 9, 2026: TIN. Auto-filled from the customer when Zoho has
                one; typed here when it does not, because Zoho REFUSES to
                create a Sales Order for a business-subtype contact with an
                empty TIN. What is typed here is written to the CONTACT before
                the Sales Order is created (orders.controller.js), not just
                onto the order — otherwise supplying it would not actually fix
                the thing it exists to fix. */}
            {selectedCustomer && (
              <Field
                label="TIN"
                help={
                  selectedCustomer.tin
                    ? 'From this customer’s Zoho record.'
                    : 'Zoho has no TIN for this customer. Zoho rejects Sales Orders for business accounts without one — entering it here saves it to the customer too.'
                }
              >
                <input
                  type="text"
                  value={customerTin}
                  onChange={(e) => setCustomerTin(e.target.value)}
                  placeholder="000-000-000-000"
                  className={inputClass}
                />
              </Field>
            )}

            {/* Delivery mini-section — kept alongside the fields above since
                Dispatch depends on an actual address to ship credit orders to. */}
            <div className="rounded-xl border border-slate-200 bg-surface/40 p-4 space-y-4">
              <h3 className="text-xs font-bold uppercase tracking-wide text-ink-secondary">Delivery</h3>
              <Field label="Delivery Address" required>
                <textarea
                  value={deliveryAddress}
                  onChange={e => setDeliveryAddress(e.target.value)}
                  placeholder="Complete hospital, clinic, or residential shipping address..."
                  rows={2}
                  className={`${inputClass} resize-y`}
                  required
                />
                {isFetchingZohoAddress && (
                  <p className="text-[11px] text-ink-secondary flex items-center gap-1 mt-1">
                    <Loader2 size={11} className="animate-spin" /> Fetching this customer's address from Zoho...
                  </p>
                )}
              </Field>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field label="Receiver Name">
                  <input type="text" value={receiverName} onChange={e => setReceiverName(e.target.value)} placeholder="Who will receive the delivery" className={inputClass} />
                </Field>
                <Field label="Receiver Contact No.">
                  <input type="tel" value={receiverContactNo} onChange={e => setReceiverContactNo(e.target.value)} placeholder="09XXXXXXXXX" className={inputClass} />
                </Field>
              </div>

              {/* Sep 9, 2026: hospital-only, and here rather than up with
                  Source/Invoicing From — the Guarantee Letter and who collects
                  the delivery are both facts about the shipment, and reading
                  them next to the address is how anyone checking a hospital
                  order actually reads them. */}
              {isHospitalOrder && (
                <>
                  {/* Sep 15, 2026: optional — see isFormValid. */}
                  <Field label="GL Number" help="Guarantee Letter reference — e.g. the GL number issued by DSWD. Optional.">
                    <input
                      type="text"
                      value={glNumber}
                      onChange={(e) => setGlNumber(e.target.value)}
                      placeholder="e.g. GL-2026-00123"
                      className={inputClass}
                    />
                  </Field>

                  <Field label="Receiver" help="Who physically receives the delivery. Optional.">
                    <select
                      value={receiverType}
                      onChange={(e) => setReceiverType(e.target.value)}
                      className={inputClass}
                    >
                      <option value="">-- Select receiver --</option>
                      {RECEIVER_TYPES.map((r) => (
                        <option key={r.value} value={r.value}>{r.label}</option>
                      ))}
                    </select>
                  </Field>
                </>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <Field label="Payment Terms" required help="Type to see suggestions (matches Zoho's list, plus PDC/NET), or enter your own.">
                <SuggestField
                  value={paymentTerms}
                  onChange={setPaymentTerms}
                  suggestions={PAYMENT_TERMS_SUGGESTIONS}
                  placeholder="e.g. PDC 30, NET 30, Net 15"
                />
                {/* Sep 19, 2026: what to attach as proof, driven by whichever
                    of PDC/NET is in what's typed — a post-dated cheque and a
                    bank transfer are different proof, and the two are easy to
                    conflate at a glance. */}
                {isPaidTerms(paymentTerms) && (
                  <p className="text-[11px] text-red-600 mt-1.5">
                    "Paid" isn't a term you can pick. Finance marks an order Paid once the payment is confirmed. Use Advanced Payment, CASH, COD or the terms that apply.
                  </p>
                )}
                {paymentTermsProofHint(paymentTerms) && (
                  <p className="text-[11px] text-amber-800 bg-state-warning-light border border-state-warning/30 rounded px-2 py-1 mt-1.5">
                    {paymentTermsProofHint(paymentTerms)}
                  </p>
                )}
              </Field>

              <Field label="Source" required>
                <select value={orderSource} onChange={e => setOrderSource(e.target.value)} className={inputClass} required>
                  <option value="">-- Select source --</option>
                  {SOURCE_OPTIONS.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                </select>
              </Field>

              {/* Sep 9, 2026: is the customer themselves the prescribing
                  doctor? Starts unanswered on purpose — a default here would
                  mean most orders quietly carry whichever answer happened to
                  be pre-selected rather than one somebody gave. */}
              <Field label="Is the customer the doctor?">
                <div className="flex items-center gap-4 pt-1.5">
                  {[{ v: 'yes', l: 'Yes' }, { v: 'no', l: 'No' }].map(({ v, l }) => (
                    <label key={v} className="inline-flex items-center gap-1.5 text-sm text-ink-primary cursor-pointer select-none">
                      <input
                        type="radio"
                        name="is-doctor"
                        value={v}
                        checked={isDoctor === v}
                        onChange={() => setIsDoctor(v)}
                        className="text-getmeds-blue focus:ring-getmeds-blue"
                      />
                      {l}
                    </label>
                  ))}
                </div>
              </Field>

              {/* Answered Yes, the doctor IS the customer, so the name is
                  already known and shown rather than retyped — retyping what
                  is on screen produces typos, not answers.

                  Sep 11, 2026: optional on an ordinary order. Sep 15, 2026:
                  and on a hospital one too — see isFormValid. */}
              <Field
                label="Doctor Name"
                help={
                  isDoctor === 'yes'
                    ? 'The selected customer is the doctor.'
                    : 'Referring / prescribing doctor — suggestions pulled from customers tagged as doctors.'
                }
              >
                {isDoctor === 'yes' ? (
                  <input
                    type="text"
                    value={effectiveDoctorName}
                    readOnly
                    className={`${inputClass} bg-slate-50 text-ink-secondary cursor-not-allowed`}
                  />
                ) : (
                  <SuggestField
                    value={doctorName}
                    onChange={setDoctorName}
                    suggestions={doctorSuggestions}
                    placeholder="Referring / prescribing doctor"
                  />
                )}
              </Field>

              <Field label="Invoicing From" required help="Determines which entity this order is invoiced under.">
                <select value={invoicingFrom} onChange={e => setInvoicingFrom(e.target.value)} className={inputClass} required>
                  <option value="">-- Select invoicing entity --</option>
                  {INVOICING_FROM_OPTIONS.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                </select>
              </Field>

              <Field label="Delivery Method" required help="Type to see suggestions, or enter your own.">
                <SuggestField
                  value={deliveryMethod}
                  onChange={setDeliveryMethod}
                  suggestions={DELIVERY_METHOD_SUGGESTIONS}
                  placeholder="e.g. LBC, Grab Express, Own Rider"
                />
              </Field>

            </div>

            {/* Sep 9, 2026: renamed from "Remarks" and now required. Same
                column (delivery_notes) — this is what actually reaches
                Dispatch, and "no special instructions" is worth saying
                explicitly rather than leaving as a blank nobody can tell from
                an unfilled form. */}
            <Field label="Customer Remarks" required>
              <textarea
                value={deliveryNotes}
                onChange={e => setDeliveryNotes(e.target.value)}
                placeholder="e.g. Attn: Dr. Santos, Room 302. Handle with cold chain packaging. Write 'None' if there are no special instructions."
                rows={2}
                className={`${inputClass} resize-y`}
                required
              />
            </Field>

            {/* Sep 9, 2026: last in this section, and on its own row rather
                than back in the grid above — the Master Form's sequence puts
                it after Customer Remarks, and a date input is the one field
                here people reliably forget when it is buried mid-grid. */}
            {/* Sep 9, 2026: Expected Shipment Date. The one new field here
                that reaches Zoho — it maps to the Sales Order's own
                `shipment_date` (see LiveZohoAdapter.createSalesOrder). */}
            <Field label="Expected Shipment Date" required help="Sent to Zoho as the Sales Order's expected shipment date.">
              <input
                type="date"
                value={expectedShipmentDate}
                onChange={(e) => setExpectedShipmentDate(e.target.value)}
                className={inputClass}
                required
              />
            </Field>
          </div>

          {/* SECTION 3: ORDER DETAILS (PRODUCT AUTOCOMPLETE + CART) */}
          <div className="p-4 sm:p-6 lg:p-8 space-y-5 overflow-visible">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-md bg-getmeds-blue/15 flex items-center justify-center text-getmeds-blue">
                  <Package size={16} />
                </div>
                <h2 className="text-base font-bold text-ink-primary">3. Order Details <span className="text-state-error">*</span></h2>
              </div>
              <span className="text-xs font-semibold text-ink-secondary">
                {items.length} {items.length === 1 ? 'item' : 'items'} in requisition
              </span>
            </div>

            {/* Standalone ProductAutocomplete Component */}
            <div className="bg-surface p-4 rounded-xl border border-slate-200/80">
              <label className="block text-xs font-bold uppercase tracking-wider text-ink-primary mb-2">
                Quick Product Search & Add
              </label>
              <ProductAutocomplete
                products={products}
                onSelect={handleProductSelect}
                placeholder="Type to search medicine name, SKU, or category (e.g. Paracetamol, Amoxicillin)..."
              />
              {/* Dec 9, 2026: or scan a PO / prescription to add its lines. */}
              <div className="mt-2 flex flex-wrap items-start gap-3">
                <ScanToFill profile="order" label="Scan PO / prescription" hint="A purchase order or prescription" onFields={addScannedItems} />
                {scanLeftovers.length > 0 && (
                  <div className="text-[11px] text-amber-900 rounded-md bg-amber-50 border border-amber-200 px-2.5 py-1.5">
                    <p className="font-semibold">Not matched to a product; search and add these:</p>
                    <ul className="list-disc ml-4">{scanLeftovers.map((l, i) => <li key={i}>{l.qty} × {l.description}</li>)}</ul>
                    <button type="button" className="underline" onClick={() => setScanLeftovers([])}>Done</button>
                  </div>
                )}
              </div>
              <p className="text-[11px] text-ink-secondary mt-1.5">
                Click any product in the floating dropdown to add it to the requisition table below.
              </p>
            </div>

            {/* Sep 15, 2026: what Dispatch has said about the stock of an item
                in this order — out of stock, low, back — so the rep knows
                before submitting, not after. A warning, never a block. */}
            {(() => {
              const inOrder = new Set(items.map((i) => String(i.productId)));
              const notices = (stockAnnouncements || []).filter((a) => inOrder.has(String(a.product_id)));
              if (!notices.length) return null;
              return (
                <div className="space-y-1.5">
                  <p className="text-[11px] font-bold uppercase tracking-wide text-ink-secondary">📢 Announcements about items in this order</p>
                  {notices.map((a) => <StockAnnouncementLine key={a.id} a={a} />)}
                </div>
              );
            })()}

            {/* Sep 14, 2026: Item Tax Preference, as on Zoho's own Sales Order.
                One setting for the whole order, like Zoho's, rather than per
                line: a single order mixing both would be one nobody could read
                back. */}
            {items.length > 0 && (
              <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 mb-2">
                <span className="text-[11px] text-ink-secondary">
                  {taxInclusive ? 'Rates already include VAT.' : 'VAT is added on top of the rates.'}
                </span>
                <label htmlFor="tax-preference" className="text-xs font-semibold text-ink-secondary">
                  Item tax preference
                </label>
                <select
                  id="tax-preference"
                  value={taxInclusive ? 'inclusive' : 'exclusive'}
                  onChange={(e) => setTaxInclusive(e.target.value === 'inclusive')}
                  className="border border-slate-300 rounded-md py-1 px-2 text-xs font-semibold text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue"
                >
                  <option value="exclusive">Tax Exclusive</option>
                  <option value="inclusive">Tax Inclusive</option>
                </select>
              </div>
            )}

            {/* Sep 22, 2026: at least one item explicitly billed under the
                OTHER entity — this order becomes a split-invoicing one, two
                Zoho Sales Orders instead of one. See services/orderSplitService.js
                on the backend. Shown only once it's actually true — an
                untouched order gets no banner and behaves exactly as
                before this existed. */}
            {(() => {
              const splitEntity = items.find((i) => i.invoicingFrom && i.invoicingFrom !== invoicingFrom)?.invoicingFrom;
              if (!splitEntity) return null;
              return (
                <div className="border border-getmeds-blue/30 bg-getmeds-blue/5 rounded-lg p-3 text-xs text-ink-secondary">
                  <span className="font-bold text-getmeds-blue">Split order:</span>{' '}
                  this will create <span className="font-semibold text-ink-primary">two</span> Zoho Sales Orders —
                  one under <span className="font-semibold text-ink-primary">{invoicingFrom}</span> and one under{' '}
                  <span className="font-semibold text-ink-primary">{splitEntity}</span>. Dispatch and Finance will
                  each see and handle both as this one order.
                </div>
              );
            })()}

            {/* Cart Line Items Table */}
            {items.length === 0 ? (
              <div className="text-center py-10 border-2 border-dashed border-slate-200 rounded-xl bg-white text-ink-secondary text-sm">
                <ShoppingCart className="w-8 h-8 mx-auto mb-2 text-slate-300" />
                <p className="font-semibold text-ink-primary">Requisition cart is currently empty</p>
                <p className="text-xs text-ink-secondary mt-0.5">Use the search box above to add pharmaceutical line items.</p>
              </div>
            ) : (
              <>
                {/* Desktop Table View */}
                <div className="hidden md:block border border-slate-200 rounded-xl overflow-x-auto shadow-2xs">
                  <table className="min-w-full divide-y divide-slate-200 text-xs sm:text-sm">
                    <thead className="bg-surface">
                      <tr>
                        <th className="px-4 py-3 text-left font-bold text-ink-secondary uppercase tracking-wider">Item Details</th>
                        <th className="px-3 py-3 text-center font-bold text-ink-secondary uppercase tracking-wider">Qty</th>
                        <th className="px-3 py-3 text-right font-bold text-ink-secondary uppercase tracking-wider">Price</th>
                        <th className="px-3 py-3 text-right font-bold text-ink-secondary uppercase tracking-wider">Discount</th>
                        <th
                          className="px-3 py-3 text-center font-bold text-ink-secondary uppercase tracking-wider"
                          title="The tax for each line. It is sent to Zoho with the order, so Zoho bills the same."
                        >
                          Tax <span className="text-[9px] normal-case font-medium text-ink-secondary/70">(this order only)</span>
                        </th>
                        <th className="px-4 py-3 text-right font-bold text-ink-secondary uppercase tracking-wider">Amount</th>
                        <th className="px-3 py-3 text-center font-bold text-ink-secondary uppercase tracking-wider w-12"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {items.map((item, idx) => {
                        const line = lineAmounts[idx];
                        return (
                          <React.Fragment key={idx}>
                          <tr className="hover:bg-surface/50 transition-colors">
                            <td className="px-4 py-3 min-w-[11rem]">
                              <p className="font-semibold text-ink-primary whitespace-nowrap">{item.name}</p>
                              <span className="text-[11px] font-mono text-ink-secondary">{item.sku}</span>
                              <div><B1T1Badge item={item} /></div>
                              {/* Sep 18, 2026: why THIS line is priced the way it is — a
                                  discount agreed with the customer, a rate override —
                                  so Management and Finance see the reason, not just the
                                  number, wherever they review the order's items. */}
                              <input
                                type="text"
                                value={item.priceRemark || ''}
                                onChange={(e) => handleUpdateItemField(idx, 'priceRemark', e.target.value)}
                                maxLength={300}
                                placeholder="Price remark (optional) — why this rate/discount"
                                title="Visible to Management and Finance"
                                className="mt-1 block w-full text-[11px] text-ink-secondary placeholder:text-ink-secondary/50 border border-transparent hover:border-slate-200 focus:border-getmeds-blue rounded px-1 py-0.5 focus:outline-none focus:ring-1 focus:ring-getmeds-blue bg-transparent focus:bg-white"
                              />
                              {/* Sep 22, 2026: per-line override of the order's
                                  own Invoicing From — set this to the OTHER
                                  entity and the order splits into two Zoho
                                  Sales Orders on submit. Originally
                                  Management/admin only, mirroring
                                  Rate/Discount below — opened up to MedReps
                                  too, since a MedRep raising the order is the
                                  one who actually knows a given line belongs
                                  to the other entity, same as they already
                                  pick the order's own Invoicing From. */}
                              {invoicingFrom && (
                                <select
                                  value={item.invoicingFrom || ''}
                                  onChange={(e) => handleUpdateItemField(idx, 'invoicingFrom', e.target.value)}
                                  title="Bill this line under a different entity than the order's own Invoicing From — creates a second Zoho Sales Order for it"
                                  className="mt-1 block w-full text-[11px] font-semibold text-ink-secondary border border-transparent hover:border-slate-200 focus:border-getmeds-blue rounded px-1 py-0.5 focus:outline-none focus:ring-1 focus:ring-getmeds-blue bg-transparent focus:bg-white"
                                >
                                  <option value="">Invoicing From: {invoicingFrom} (follows order)</option>
                                  {INVOICING_FROM_OPTIONS.filter((v) => v !== invoicingFrom).map((v) => (
                                    <option key={v} value={v}>Invoicing From: {v} (split)</option>
                                  ))}
                                </select>
                              )}
                            </td>
                            <td className="px-3 py-3 text-center">
                              <input
                                type="text"
                                inputMode="numeric"
                                value={item.quantity}
                                onChange={e => handleUpdateItemField(idx, 'quantity', e.target.value)}
                                onBlur={() => handleNormalizeItemField(idx, 'quantity')}
                                onFocus={e => e.target.select()}
                                className="w-16 text-center border border-slate-300 rounded py-1 text-xs font-bold text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue"
                              />
                            </td>
                            <td className="px-3 py-3 text-right">
                              <input
                                type="text"
                                inputMode="decimal"
                                value={item.rate}
                                onChange={e => handleUpdateItemField(idx, 'rate', e.target.value)}
                                onBlur={() => handleNormalizeItemField(idx, 'rate')}
                                onFocus={e => e.target.select()}
                                className="w-20 text-right border border-slate-300 rounded py-1 px-1.5 text-xs font-bold text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue"
                              />
                            </td>
                            <td className="px-3 py-3 text-right">
                              <input
                                type="text"
                                inputMode="decimal"
                                value={item.discount}
                                onChange={e => handleUpdateItemField(idx, 'discount', e.target.value)}
                                onBlur={() => handleNormalizeItemField(idx, 'discount')}
                                onFocus={e => e.target.select()}
                                className="w-20 text-right border border-slate-300 rounded py-1 px-1.5 text-xs font-bold text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue"
                              />
                            </td>
                            <td className="px-3 py-3 text-center">
                              {/* Sep 14, 2026: used to show the item's own Zoho tax as a
                                  read-only badge — Zoho applies that tax to the line
                                  whatever the app sends, so a per-line choice here could
                                  only disagree with what the customer is billed there.
                                  Sep 18, 2026: made editable for every item on request —
                                  picking a preset here changes THIS order's price/total;
                                  Zoho still bills at the item's own tax on sync (see the
                                  column header). */}
                              <select
                                value={item.taxOption}
                                onChange={e => handleTaxOptionChange(idx, e.target.value)}
                                title={
                                  item.zohoTaxPercent != null
                                    ? `Zoho has this item at ${item.zohoTaxLabel || 'VAT'} (${item.zohoTaxPercent}%) — the tax picked here is the one sent to Zoho`
                                    : 'Not yet pulled from Zoho — the tax picked here is the one sent to Zoho'
                                }
                                className="border border-slate-300 rounded py-1 px-1 text-[11px] font-semibold text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue"
                              >
                                {TAX_OPTIONS.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                              </select>
                            </td>
                            <td className="px-4 py-3 text-right font-bold text-ink-primary font-mono whitespace-nowrap">
                              {peso(line.amount)}
                            </td>
                            <td className="px-3 py-3 text-center">
                              <button
                                type="button"
                                onClick={() => handleRemoveItem(idx)}
                                className="p-1.5 text-slate-400 hover:text-state-error hover:bg-state-error-light rounded transition-colors"
                                title="Remove item"
                              >
                                <Trash2 size={15} />
                              </button>
                            </td>
                          </tr>
                          {b1t1Free(item) > 0 && <FreeRowDesktop item={item} />}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                    {/* Dynamic totals breakdown footer */}
                    <tfoot className="bg-surface/80 border-t-2 border-slate-200">
                      <tr>
                        <td colSpan={5} className="px-4 py-2 text-right font-semibold text-ink-secondary text-xs">Subtotal</td>
                        <td colSpan={2} className="px-4 py-2 text-right font-semibold text-ink-primary font-mono text-xs">{peso(totals.subtotal)}</td>
                      </tr>
                      {totals.discount > 0 && (
                        <tr>
                          <td colSpan={5} className="px-4 py-2 text-right font-semibold text-ink-secondary text-xs">Total Discount</td>
                          <td colSpan={2} className="px-4 py-2 text-right font-semibold text-state-error font-mono text-xs">-{peso(totals.discount)}</td>
                        </tr>
                      )}
                      {totals.tax > 0 && (
                        <tr>
                          {/* Inclusive: the VAT is already inside the amounts above,
                              so it is shown for information and NOT added again. */}
                          <td colSpan={5} className="px-4 py-2 text-right font-semibold text-ink-secondary text-xs">
                            {taxInclusive ? 'Tax (included in the rates above)' : 'Total Tax'}
                          </td>
                          <td colSpan={2} className={`px-4 py-2 text-right font-semibold font-mono text-xs ${taxInclusive ? 'text-ink-secondary' : 'text-ink-primary'}`}>
                            {taxInclusive ? '' : '+'}{peso(totals.tax)}
                          </td>
                        </tr>
                      )}
                      <tr>
                        <td colSpan={5} className="px-4 py-3.5 text-right font-bold text-ink-primary uppercase tracking-wider text-xs">
                          Grand Total:
                        </td>
                        <td colSpan={2} className="px-4 py-3.5 text-right font-extrabold text-getmeds-blue text-base font-mono">
                          {peso(grandTotal)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>

                {/* Mobile Cards View */}
                <div className="block md:hidden space-y-3">
                  {items.map((item, idx) => {
                    const line = lineAmounts[idx];
                    return (
                      <React.Fragment key={idx}>
                      <div className="p-3.5 bg-white border border-slate-200 rounded-xl space-y-3 shadow-2xs">
                        {/* Header: Name, SKU, Remove */}
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="font-semibold text-sm text-ink-primary leading-snug">{item.name}</p>
                            <span className="text-[11px] font-mono text-ink-secondary">{item.sku}</span>
                            <div><B1T1Badge item={item} /></div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRemoveItem(idx)}
                            className="p-1.5 text-slate-400 hover:text-state-error hover:bg-state-error-light rounded transition-colors shrink-0"
                            title="Remove item"
                          >
                            <Trash2 size={16} />
                          </button>
                        </div>

                        {/* Price Remark & Invoicing From */}
                        <div className="space-y-1.5">
                          <input
                            type="text"
                            value={item.priceRemark || ''}
                            onChange={(e) => handleUpdateItemField(idx, 'priceRemark', e.target.value)}
                            maxLength={300}
                            placeholder="Price remark (optional)"
                            className="block w-full text-xs text-ink-secondary placeholder:text-ink-secondary/50 border border-slate-200 focus:border-getmeds-blue rounded px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-getmeds-blue bg-surface/50 focus:bg-white"
                          />
                          {invoicingFrom && (
                            <select
                              value={item.invoicingFrom || ''}
                              onChange={(e) => handleUpdateItemField(idx, 'invoicingFrom', e.target.value)}
                              className="block w-full text-xs font-semibold text-ink-secondary border border-slate-200 focus:border-getmeds-blue rounded px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-getmeds-blue bg-surface/50 focus:bg-white"
                            >
                              <option value="">Invoicing From: {invoicingFrom} (follows order)</option>
                              {INVOICING_FROM_OPTIONS.filter((v) => v !== invoicingFrom).map((v) => (
                                <option key={v} value={v}>Invoicing From: {v} (split)</option>
                              ))}
                            </select>
                          )}
                        </div>

                        {/* Qty & Price Row */}
                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <div>
                            <label className="block text-[11px] font-medium text-ink-secondary mb-1">Quantity</label>
                            <input
                              type="text"
                              inputMode="numeric"
                              value={item.quantity}
                              onChange={e => handleUpdateItemField(idx, 'quantity', e.target.value)}
                              onBlur={() => handleNormalizeItemField(idx, 'quantity')}
                              onFocus={e => e.target.select()}
                              className="w-full text-center border border-slate-300 rounded py-1 text-xs font-bold text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-medium text-ink-secondary mb-1">Price</label>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={item.rate}
                              onChange={e => handleUpdateItemField(idx, 'rate', e.target.value)}
                              onBlur={() => handleNormalizeItemField(idx, 'rate')}
                              onFocus={e => e.target.select()}
                              className="w-full text-right border border-slate-300 rounded py-1 px-2 text-xs font-bold text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue"
                            />
                          </div>
                        </div>

                        {/* Discount & Tax Row */}
                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <div>
                            <label className="block text-[11px] font-medium text-ink-secondary mb-1">Discount</label>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={item.discount}
                              onChange={e => handleUpdateItemField(idx, 'discount', e.target.value)}
                              onBlur={() => handleNormalizeItemField(idx, 'discount')}
                              onFocus={e => e.target.select()}
                              className="w-full text-right border border-slate-300 rounded py-1 px-2 text-xs font-bold text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-medium text-ink-secondary mb-1">Tax</label>
                            <select
                              value={item.taxOption}
                              onChange={e => handleTaxOptionChange(idx, e.target.value)}
                              className="w-full border border-slate-300 rounded py-1 px-1.5 text-xs font-semibold text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue"
                            >
                              {TAX_OPTIONS.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                            </select>
                          </div>
                        </div>

                        {/* Line Amount */}
                        <div className="pt-2 border-t border-slate-100 flex items-center justify-between">
                          <span className="text-xs text-ink-secondary">Line Total</span>
                          <span className="text-sm font-bold text-ink-primary font-mono">{peso(line.amount)}</span>
                        </div>
                      </div>
                      {b1t1Free(item) > 0 && (
                        <div className="p-3.5 bg-fuchsia-50/40 border border-fuchsia-200 rounded-xl space-y-1.5 shadow-2xs">
                          <p className="font-semibold text-sm text-ink-primary leading-snug">{item.name}</p>
                          <FreeTag />
                          <div className="flex justify-between text-xs text-ink-secondary pt-1">
                            <span>Qty <b className="text-ink-primary">{b1t1Free(item)}</b> · Price <b className="text-ink-primary">0.00</b> · {lineTaxLabel(item)}</span>
                            <span className="font-bold text-ink-primary font-mono">{peso(0)}</span>
                          </div>
                        </div>
                      )}
                      </React.Fragment>
                    );
                  })}

                  {/* Mobile Totals Summary Card */}
                  <div className="p-3.5 bg-surface border border-slate-200 rounded-xl space-y-2 text-xs">
                    <div className="flex justify-between text-ink-secondary">
                      <span>Subtotal</span>
                      <span className="font-semibold text-ink-primary font-mono">{peso(totals.subtotal)}</span>
                    </div>
                    {totals.discount > 0 && (
                      <div className="flex justify-between text-state-error">
                        <span>Total Discount</span>
                        <span className="font-semibold font-mono">-{peso(totals.discount)}</span>
                      </div>
                    )}
                    {totals.tax > 0 && (
                      <div className="flex justify-between text-ink-secondary">
                        <span>{taxInclusive ? 'Tax (included)' : 'Total Tax'}</span>
                        <span className={`font-semibold font-mono ${taxInclusive ? 'text-ink-secondary' : 'text-ink-primary'}`}>
                          {taxInclusive ? '' : '+'}{peso(totals.tax)}
                        </span>
                      </div>
                    )}
                    <div className="pt-2 border-t border-slate-200 flex justify-between items-center text-sm">
                      <span className="font-bold text-ink-primary uppercase tracking-wider text-xs">Grand Total:</span>
                      <span className="font-extrabold text-getmeds-blue text-base font-mono">{peso(grandTotal)}</span>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>

          {/* ── SECTION 4: ATTACHMENTS ──────────────────────────────────────
              Sep 9, 2026: was one "3. Terms & Attachments" section with Terms
              first. Split, and reordered, to match the Master Form's sequence
              — attachments then terms. Attachments lead because they are the
              part that can BLOCK submission (a hospital order needs four of
              them; every other order needs a proof of payment or a stated
              reason), and Terms & Conditions is free text that never does. */}
          <div className="p-4 sm:p-6 lg:p-8 space-y-5">
            <div className="flex items-center gap-2.5 pb-2 border-b border-slate-100">
              <div className="w-7 h-7 rounded-md bg-getmeds-blue/15 flex items-center justify-center text-getmeds-blue">
                <Paperclip size={16} />
              </div>
              <h2 className="text-base font-bold text-ink-primary">4. Attachments</h2>
            </div>

            {/* Sep 4, 2026: proof of payment, replacing the dead "Attach
                File(s)" control that used to sit here and discard whatever was
                dropped on it.
                Sep 5, 2026: generalized to match Zoho's own "Attach File(s) to
                Sales Order" — any number of files, each tagged with a type.
                The Submit button still stays locked until there is at least
                one Proof of Payment file OR a reason there is none, so
                Finance never opens an order and finds a blank where the
                evidence should be; an 'Other' file never satisfies that on
                its own. */}
            <Field
              label="Attach File(s) to Sales Order"
              help={isBackOffice
                ? "A deposit slip, transfer screenshot, purchase order, or any other file worth attaching. Tag each as Proof of Payment, Purchase Order, or Other — Finance only reviews Proof of Payment files when they verify the order for invoicing."
                : "A deposit slip, transfer screenshot, purchase order, or any other file worth attaching. Tag each as Proof of Payment, Purchase Order, or Other — Finance only reviews Proof of Payment files when they verify the order for invoicing. If there's no proof of payment yet, say why below."}
            >
              {/* Sep 9, 2026: the hospital checklist. Driven by
                  HOSPITAL_REQUIRED_ATTACHMENTS and the staged files' own tags,
                  so what is shown here and what the submit gate enforces are
                  literally the same computation — a checklist that can say
                  "all four attached" while the button stays disabled is worse
                  than no checklist. */}
              {isHospitalOrder && (
                <div className="mb-3 rounded-xl border border-indigo-200 bg-indigo-50/60 p-3">
                  <p className="text-[11px] font-bold uppercase tracking-wide text-indigo-900 mb-2">
                    Requested for a hospital order — optional
                  </p>
                  <ul className="space-y-1">
                    {HOSPITAL_REQUIRED_ATTACHMENTS.map((t) => {
                      const attached = stagedTypes.has(t.value);
                      return (
                        <li
                          key={t.value}
                          className={`flex items-center gap-1.5 text-xs ${attached ? 'text-pharmacy-green-dark font-semibold' : 'text-indigo-900'}`}
                        >
                          {attached ? <CheckCircle size={13} /> : <AlertCircle size={13} className="text-indigo-400" />}
                          {t.label}
                          {!attached && <span className="text-indigo-500">— not attached yet</span>}
                        </li>
                      );
                    })}
                  </ul>
                  <p className="mt-2 text-[11px] text-indigo-800">
                    Attach each file below and tag it with the matching type in the dropdown next to it.
                    The order can be submitted without them — anything missing can be attached later
                    from the order's Attachments tab.
                  </p>
                </div>
              )}

              {stagedAttachments.length > 0 && (
                <div className="space-y-2 mb-3">
                  {stagedAttachments.map((a) => (
                    <div
                      key={a.localId}
                      className="flex items-center justify-between gap-2 bg-pharmacy-green/10 border border-pharmacy-green/40 rounded-xl px-3 py-2.5 text-sm"
                    >
                      <span className="flex flex-col min-w-0 flex-1">
                        <span className="flex items-center gap-2 min-w-0 text-ink-primary font-medium">
                          <Paperclip size={14} className="shrink-0 text-pharmacy-green-dark" />
                          <span className="truncate">{a.file.name}</span>
                          <span className="text-xs text-ink-secondary shrink-0">
                            ({(a.file.size / 1024 / 1024).toFixed(1)} MB)
                          </span>
                        </span>
                        {a.fileType === 'other' && (
                          <input
                            type="text"
                            value={a.customName || ''}
                            onChange={(e) => handleAttachmentNameChange(a.localId, e.target.value)}
                            placeholder="Name this file * (e.g. BIR 2303, LTO, Mayor's Permit)"
                            maxLength={60}
                            className={`mt-1.5 w-full text-xs rounded-lg border px-2 py-1 bg-white ${cleanFileBase(a.customName) ? 'border-slate-300' : 'border-amber-400'}`}
                          />
                        )}
                        <span className="mt-1 text-[11px] text-ink-secondary truncate">
                          Uploads as <span className="font-mono text-ink-primary">
                            {a.fileType === 'other'
                              ? `${cleanFileBase(a.customName) || '…'}_<GM order no.>`
                              : `${TYPE_NAME[a.fileType] || a.fileType}_<GM order no.>`}{(a.file.name.match(/\.[A-Za-z0-9]+$/) || [''])[0].toLowerCase()}
                          </span>
                        </span>
                      </span>
                      <span className="flex items-center gap-2 shrink-0">
                        <select
                          value={a.fileType}
                          onChange={(e) => handleAttachmentTypeChange(a.localId, e.target.value)}
                          className="text-xs border border-slate-300 rounded-lg px-2 py-1 bg-white text-ink-primary"
                        >
                          {ATTACHMENT_TYPES.map(t => (
                            <option key={t.value} value={t.value}>{t.label}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => handleRemoveAttachment(a.localId)}
                          className="p-0.5 text-slate-400 hover:text-state-error rounded-full"
                          title="Remove"
                        >
                          <X size={14} />
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Sep 5, 2026 (2): desktop gets a drag-and-drop zone; mobile
                  keeps the original click-to-choose pair. A touch device has
                  no "drag a file in from the OS" gesture the way a desktop
                  does, so the two affordances are genuinely different tools
                  for their platforms rather than one being a fallback for
                  the other — shown/hidden with Tailwind's `sm:` breakpoint
                  rather than any device sniffing. */}
              <label
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`hidden sm:flex flex-col items-center justify-center gap-1.5 border-2 border-dashed rounded-xl py-8 px-4 text-center cursor-pointer transition-colors ${
                  isDragActive
                    ? 'border-getmeds-blue bg-getmeds-blue/10'
                    : 'border-slate-300 hover:border-getmeds-blue hover:bg-getmeds-blue/5'
                }`}
              >
                <Paperclip size={18} className="text-ink-secondary" />
                <p className="text-sm text-ink-secondary">
                  <span className="font-semibold text-getmeds-blue">Drag & drop files here</span>, click to browse, or paste a
                  copied image (Ctrl+V)
                </p>
                <p className="text-[11px] text-ink-secondary/70">Photos, PDFs, Word or Excel files — up to 15 MB each</p>
                <input type="file" accept={PROOF_ACCEPT} multiple onChange={handleFilesSelected} className="hidden" />
              </label>

              {/* Two inputs rather than one: `capture` opens the camera
                  straight away, which is right at the counter and wrong
                  when the slip was photographed earlier and is sitting in
                  the gallery. `multiple` lets several files be picked in one
                  go from a gallery/file browser; each lands as its own
                  staged row above, defaulted to Proof of Payment. */}
              <div className="flex sm:hidden flex-wrap gap-2">
                <label className="flex items-center justify-center gap-2 flex-1 min-w-[9rem] border-2 border-dashed border-slate-300 rounded-xl py-4 cursor-pointer hover:border-getmeds-blue hover:bg-getmeds-blue/5 transition-colors text-sm text-ink-secondary">
                  <Paperclip size={16} />
                  Take photo
                  <input type="file" accept={PROOF_ACCEPT} capture="environment" onChange={handleFilesSelected} className="hidden" />
                </label>
                <label className="flex items-center justify-center gap-2 flex-1 min-w-[9rem] border-2 border-dashed border-slate-300 rounded-xl py-4 cursor-pointer hover:border-getmeds-blue hover:bg-getmeds-blue/5 transition-colors text-sm text-ink-secondary">
                  <Paperclip size={16} />
                  Choose file(s)
                  <input type="file" accept={PROOF_ACCEPT} multiple onChange={handleFilesSelected} className="hidden" />
                </label>
              </div>

              {!hasStagedProof && !isBackOffice && (
                <div className="mt-4">
                  <label className="block text-xs font-semibold text-ink-primary mb-1.5">
                    No proof of payment? Say why <span className="text-state-error">*</span>
                  </label>
                  <select
                    value={noProofReason}
                    onChange={(e) => setNoProofReason(e.target.value)}
                    className={inputClass}
                  >
                    <option value="">Select a reason…</option>
                    {NO_PROOF_REASONS.map(r => (
                      <option key={r.value} value={r.value}>{r.label}</option>
                    ))}
                  </select>

                  {noProofReason && (
                    <textarea
                      value={noProofNote}
                      onChange={(e) => setNoProofNote(e.target.value)}
                      rows={2}
                      placeholder={noProofReason === 'other'
                        ? 'Required — explain briefly for Finance'
                        : 'Optional note for Finance'}
                      className={`${inputClass} resize-y mt-2`}
                    />
                  )}

                  {noProofReason === 'other' && !noProofNote.trim() && (
                    <p className="mt-1.5 text-xs text-state-warning font-medium flex items-center gap-1.5">
                      <AlertCircle size={13} /> A note is required when the reason is Other.
                    </p>
                  )}
                </div>
              )}

              {/* Sep 29, 2026: amber nudge when staged files exist but none
                  is tagged prescription, and the division is an Rx channel.
                  RX_REQUIRED channels get ⚠️; HOS (sometimes) gets ℹ️. */}
              {stagedAttachments.length > 0 && !hasStagedRx && (RX_REQUIRED_CHANNELS.includes(effectiveDivision) || RX_SOMETIMES_CHANNELS.includes(effectiveDivision)) && (
                <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  {RX_REQUIRED_CHANNELS.includes(effectiveDivision) ? (
                    <><strong>⚠️ {effectiveDivision}</strong> orders usually require a prescription. If one of these files is a prescription, tag it as "Prescription" above.</>
                  ) : (
                    <><strong>ℹ️ Some {effectiveDivision}</strong> orders need a prescription. If one of these files is one, tag it as "Prescription" above.</>
                  )}
                </div>
              )}

              {/* Sep 29, 2026: Rx-required channels must either attach a
                  prescription or give a reason. Disappears once one is staged. */}
              {!hasStagedRx && !isBackOffice && RX_REQUIRED_CHANNELS.includes(effectiveDivision) && (
                <div className="mt-4">
                  <label className="block text-xs font-semibold text-ink-primary mb-1.5">
                    No prescription? Say why <span className="text-state-error">*</span>
                  </label>
                  <textarea
                    value={noRxReason}
                    onChange={(e) => setNoRxReason(e.target.value)}
                    rows={2}
                    maxLength={500}
                    placeholder="e.g. Will upload prescription before dispatch / Doctor confirmed verbally / Pharmacy to request if needed"
                    className={`${inputClass} resize-y`}
                  />
                </div>
              )}
            </Field>
          </div>

          {/* ── SECTION 5: TERMS & CONDITIONS ───────────────────────────────
              Sep 9, 2026: its own section now — see the note on Attachments
              above. Free text, never required, and last because that is where
              the Master Form puts it. */}
          <div className="p-4 sm:p-6 lg:p-8 space-y-5">
            <div className="flex items-center gap-2.5 pb-2 border-b border-slate-100">
              <div className="w-7 h-7 rounded-md bg-getmeds-blue/15 flex items-center justify-center text-getmeds-blue">
                <FileText size={16} />
              </div>
              <h2 className="text-base font-bold text-ink-primary">5. Terms &amp; Conditions</h2>
            </div>

            <Field label="Terms and Conditions">
              <textarea
                value={termsAndConditions}
                onChange={e => setTermsAndConditions(e.target.value)}
                placeholder="Payment terms, return policy, or any conditions attached to this order..."
                rows={3}
                className={`${inputClass} resize-y`}
              />
            </Field>
          </div>

          {/* SUBMISSION CONTROLS */}
          <div className="p-4 sm:p-6 lg:p-8 bg-surface/40 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="text-xs text-ink-secondary">
              {!isFormValid ? (
                <span className="text-state-warning font-medium flex items-start gap-1.5">
                  <AlertCircle size={14} className="mt-0.5 shrink-0" />
                  <span>Missing: {missingFields.join(', ')}</span>
                </span>
              ) : (
                <span className="text-pharmacy-green-dark font-medium flex items-center gap-1.5">
                  <CheckCircle size={14} /> Requisition is valid and ready for workflow review.
                </span>
              )}
            </div>

            <div className="flex items-center gap-3 w-full sm:w-auto">
              <button
                type="button"
                onClick={onCancel || (() => navigate('/orders'))}
                className="w-1/2 sm:w-auto px-5 py-2.5 border border-slate-200 rounded-lg text-sm font-semibold text-ink-secondary bg-white hover:bg-surface hover:text-ink-primary transition-colors"
              >
                Cancel
              </button>

              <button
                type="submit"
                disabled={!isFormValid}
                className={`w-1/2 sm:w-auto flex items-center justify-center gap-2 px-7 py-2.5 rounded-lg text-sm font-bold transition-all shadow-sm ${
                  isFormValid
                    ? 'bg-getmeds-blue hover:bg-getmeds-blue-hover text-white shadow-md shadow-getmeds-blue/20 cursor-pointer'
                    : 'bg-state-neutral text-white cursor-not-allowed opacity-80'
                }`}
              >
                <ShoppingCart size={17} />
                Submit Order
              </button>
            </div>
          </div>
        </form>
      </div>

      {/* Sep 18, 2026: Dispatch flagged an item in this cart — proceed, or go
          back and edit. Rendered ahead of the review modal so it is always
          the first thing seen when it applies. */}
      {stockWarningOpen && (
        <StockWarningModal
          flagged={flaggedStockItems}
          onClose={() => setStockWarningOpen(false)}
          onProceed={handleStockWarningProceed}
        />
      )}

      {/* Review Modal */}
      <Modal
        isOpen={isReviewOpen}
        onClose={() => !mutation.isPending && setIsReviewOpen(false)}
        title="Confirm Requisition Submission"
      >
        <div className="space-y-4 text-sm text-ink-primary">
          <p className="text-xs text-ink-secondary leading-relaxed">
            Please verify the order line items and workflow route before committing this requisition.
          </p>

          <div className="bg-surface rounded-xl p-4 space-y-2.5 border border-slate-200">
            <div className="flex justify-between items-center">
              <span className="text-xs text-ink-secondary font-medium">Customer:</span>
              <span className="font-bold text-ink-primary">{selectedCustomer?.name || 'N/A'}</span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-xs text-ink-secondary font-medium">Account Type:</span>
              <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold ${
                customerType === 'credit' ? 'bg-pharmacy-green/15 text-pharmacy-green-dark border border-pharmacy-green/30' : 'bg-state-warning-light text-amber-950 border border-state-warning/30'
              }`}>
                {customerType === 'credit' ? '🏦 Credit Customer' : '💳 Direct Patient'}
              </span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-xs text-ink-secondary font-medium">Sales Order Date:</span>
              <span className="font-medium text-ink-primary">{todayLabel}</span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-xs text-ink-secondary font-medium">Salesperson:</span>
              <span className="font-medium text-ink-primary">
                {(isBackOffice ? salespersonOverride.trim() : '') || displaySalesPerson}
              </span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-xs text-ink-secondary font-medium">Division:</span>
              <span className="font-medium text-ink-primary">{effectiveDivision || '—'}</span>
            </div>
            {subDivisionInput && (
              <div className="flex justify-between items-center">
                <span className="text-xs text-ink-secondary font-medium">Sub-division:</span>
                <span className="font-medium text-ink-primary">{subDivisionInput}</span>
              </div>
            )}
            {headquarterInput.trim() && (
              <div className="flex justify-between items-center">
                <span className="text-xs text-ink-secondary font-medium">Headquarter:</span>
                <span className="font-medium text-ink-primary">{headquarterInput.trim()}</span>
              </div>
            )}
            <div className="flex justify-between items-center">
              <span className="text-xs text-ink-secondary font-medium">Source:</span>
              <span className="font-medium text-ink-primary">{orderSource}</span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-xs text-ink-secondary font-medium">Invoicing From:</span>
              <span className="font-medium text-ink-primary">{invoicingFrom}</span>
            </div>
            {paymentTerms && (
              <div className="flex justify-between items-center">
                <span className="text-xs text-ink-secondary font-medium">Payment Terms:</span>
                <span className="font-medium text-ink-primary">{paymentTerms}</span>
              </div>
            )}
            <div className="flex justify-between items-start pt-2 border-t border-slate-200">
              <span className="text-xs text-ink-secondary font-medium">Delivery Address:</span>
              <span className="font-medium text-ink-primary text-right max-w-[240px] truncate">{deliveryAddress}</span>
            </div>
            {deliveryNotes && (
              <div className="flex justify-between items-start">
                <span className="text-xs text-ink-secondary font-medium">Remarks:</span>
                <span className="text-ink-secondary text-right max-w-[240px] italic">{deliveryNotes}</span>
              </div>
            )}
          </div>

          {/* Sep 18, 2026: shown only once acknowledged, so it's plain what
              is about to be submitted alongside the flagged item(s). */}
          {stockWarningNote.trim() && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
              <span className="font-semibold">📦⚠️ Stock warning note:</span> {stockWarningNote.trim()}
            </div>
          )}

          {filledIntakeDetails.length > 0 && (
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-ink-secondary mb-2">Additional Details</h4>
              <div className="bg-surface rounded-xl p-4 space-y-2 border border-slate-200">
                {filledIntakeDetails.map((f) => (
                  <div key={f.label} className="flex justify-between items-start gap-4">
                    <span className="text-xs text-ink-secondary font-medium shrink-0">{f.label}:</span>
                    <span className="text-ink-primary text-right break-words">{f.value}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div>
            <h4 className="text-xs font-bold uppercase tracking-wider text-ink-secondary mb-2">Attachments</h4>
            <div className="bg-surface rounded-xl p-3 border border-slate-200 text-xs text-ink-primary space-y-1.5">
              {stagedAttachments.length > 0 ? (
                stagedAttachments.map(a => (
                  <span key={a.localId} className="flex items-center gap-1.5">
                    <Paperclip size={11} className="text-ink-secondary shrink-0" />
                    <span className="truncate">{a.file.name}</span>
                    <span className="text-ink-secondary shrink-0">
                      ({(ATTACHMENT_TYPES.find(t => t.value === a.fileType) || {}).label || a.fileType})
                    </span>
                  </span>
                ))
              ) : null}
              {!hasStagedProof && !isBackOffice && (
                <span className="flex items-center gap-1.5">
                  {stagedAttachments.length > 0 && <Paperclip size={11} className="text-transparent shrink-0" />}
                  No proof of payment — {(NO_PROOF_REASONS.find(r => r.value === noProofReason) || {}).label || 'no reason given'}
                  {noProofNote.trim() && <span className="text-ink-secondary"> · {noProofNote.trim()}</span>}
                </span>
              )}
            </div>
          </div>

          <div>
            <h4 className="text-xs font-bold uppercase tracking-wider text-ink-secondary mb-2">Order Line Items</h4>
            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-xs">
                <thead className="bg-surface">
                  <tr>
                    <th className="px-3 py-2 text-left font-bold text-ink-secondary">Item</th>
                    <th className="px-2 py-2 text-center font-bold text-ink-secondary">Qty</th>
                    <th className="px-3 py-2 text-right font-bold text-ink-secondary">Price</th>
                    <th className="px-3 py-2 text-right font-bold text-ink-secondary">Discount</th>
                    <th className="px-3 py-2 text-center font-bold text-ink-secondary">Tax</th>
                    <th className="px-3 py-2 text-right font-bold text-ink-secondary">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {items.map((item, idx) => (
                    <React.Fragment key={idx}>
                    <tr>
                      <td className="px-3 py-2 font-medium text-ink-primary">
                        {item.name} <span className="text-ink-secondary">({item.sku})</span>
                        {item.priceRemark?.trim() && (
                          <span className="block text-[11px] font-normal text-ink-secondary italic mt-0.5">
                            💬 {item.priceRemark.trim()}
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-2 text-center text-ink-primary font-bold">{item.quantity}</td>
                      <td className="px-3 py-2 text-right text-ink-secondary">{peso(item.rate)}</td>
                      <td className="px-3 py-2 text-right text-ink-secondary">{item.discount > 0 ? `-${peso(item.discount)}` : '—'}</td>
                      <td className="px-3 py-2 text-center text-ink-secondary">{lineTaxLabel(item)}</td>
                      <td className="px-3 py-2 text-right font-bold text-ink-primary">
                        {peso(lineAmounts[idx].amount)}
                      </td>
                    </tr>
                    {b1t1Free(item) > 0 && (
                      <tr className="bg-fuchsia-50/40">
                        <td className="px-3 py-2 font-medium text-ink-primary">
                          {item.name} <span className="text-ink-secondary">({item.sku})</span>
                          <span className="block mt-0.5"><FreeTag /></span>
                        </td>
                        <td className="px-2 py-2 text-center text-ink-primary font-bold">{b1t1Free(item)}</td>
                        <td className="px-3 py-2 text-right text-ink-secondary">{peso(0)}</td>
                        <td className="px-3 py-2 text-right text-ink-secondary">—</td>
                        <td className="px-3 py-2 text-center text-ink-secondary">{lineTaxLabel(item)}</td>
                        <td className="px-3 py-2 text-right font-bold text-ink-primary">{peso(0)}</td>
                      </tr>
                    )}
                    </React.Fragment>
                  ))}
                </tbody>
                <tfoot className="bg-surface">
                  <tr>
                    <td colSpan={5} className="px-3 py-2 text-right font-bold text-ink-primary">Grand Total:</td>
                    <td className="px-3 py-2 text-right font-extrabold text-getmeds-blue text-sm">{peso(grandTotal)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          <div className="flex justify-end gap-3 pt-3 border-t border-slate-100">
            <button
              type="button"
              disabled={mutation.isPending}
              onClick={() => setIsReviewOpen(false)}
              className="flex items-center gap-1 px-4 py-2 border border-slate-200 rounded-lg text-xs font-semibold text-ink-secondary hover:bg-surface hover:text-ink-primary disabled:opacity-50"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> Back to Edit
            </button>
            <button
              type="button"
              disabled={mutation.isPending}
              onClick={() => mutation.mutate()}
              className="flex items-center gap-1.5 px-6 py-2 bg-getmeds-blue text-white rounded-lg text-xs font-bold hover:bg-getmeds-blue-hover disabled:opacity-50 shadow-md shadow-getmeds-blue/20"
            >
              {mutation.isPending ? 'Submitting...' : 'Confirm & Submit Requisition'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Post-Submission Success Modal with Green (#61A644) Tracking Badge */}
      {submittedOrder && (
        <Modal
          isOpen={Boolean(submittedOrder)}
          onClose={() => navigate(`/orders/${submittedOrder.id}?tab=timeline`)}
          title="Order Submitted Successfully"
        >
          <div className="text-center py-4 space-y-4">
            <div className="w-16 h-16 rounded-full bg-pharmacy-green/15 text-pharmacy-green flex items-center justify-center mx-auto shadow-sm">
              <CheckCircle size={36} />
            </div>

            <div>
              <h3 className="text-lg font-bold text-ink-primary">Requisition Kicked Off!</h3>
              <p className="text-xs text-ink-secondary mt-1">
                Your order is now officially registered in the Getmeds state machine.
              </p>
            </div>

            {/* Generated Green (#61A644) Tracking Badge */}
            <div className="bg-pharmacy-green/10 border-2 border-pharmacy-green rounded-xl p-4 flex flex-col items-center justify-center gap-1">
              <span className="text-[11px] font-bold uppercase tracking-wider text-pharmacy-green-dark">
                Generated Tracking ID
              </span>
              <span className="text-2xl font-extrabold font-mono text-pharmacy-green tracking-wide">
                {submittedOrder.getmeds_order_id}
              </span>
            </div>

            <p className="text-xs text-ink-secondary">
              Workflow Status: <span className="font-semibold text-ink-primary capitalize">{submittedOrder.status?.replace(/_/g, ' ')}</span>
            </p>

            <div className="flex justify-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => navigate('/orders')}
                className="px-4 py-2 border border-slate-200 rounded-lg text-xs font-semibold text-ink-secondary hover:bg-surface hover:text-ink-primary"
              >
                Go to My Orders
              </button>
              <button
                type="button"
                onClick={() => navigate(`/orders/${submittedOrder.id}?tab=timeline`)}
                className="px-6 py-2 bg-pharmacy-green text-white rounded-lg text-xs font-bold hover:bg-pharmacy-green-hover shadow-md shadow-pharmacy-green/20"
              >
                View Order Details
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};

export default OrderForm;
