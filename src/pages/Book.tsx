import { useState, useCallback, useRef, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { Bike, Car, Truck, ArrowRight, ArrowLeft as ArrowLeftIcon, Info, CheckCircle2, ChevronUp, ChevronDown, Zap, Calendar, X, AlertTriangle, MapPin, Package, Smartphone, ShoppingBasket, Shirt, FileText } from 'lucide-react';
import { useThemeStore } from '../stores/themeStore';
import { useAuthStore } from '../stores/authStore';
import { useOrderStore } from '../stores/orderStore';
import { useContentStore } from '../stores/contentStore';
import { calculateDistance, calculatePrice, estimateFuelCost, fuelPriceFor } from '../lib/pricing';
import { discountPercentFor } from '../lib/discounts';
import { useDiscountStore } from '../stores/discountStore';
import { useFuelPriceStore } from '../stores/fuelPriceStore';
import { syncService } from '../lib/syncService';
import { cn, formatCurrency, formatDistance, formatDate } from '../lib/utils';
import { showToast } from '../components/Toast';
import { VehicleType, OrderType } from '../lib/types';
import LocationSearch from '../components/LocationSearch';
import MapView from '../components/MapView';
import RiderPhoto from '../components/RiderPhoto';
import { reverseGeocode } from '../lib/locations';

const vehicles: { type: VehicleType; icon: typeof Bike; label: string; desc: string }[] = [
  { type: 'motorcycle', icon: Bike, label: 'Motorcycle', desc: 'Fast, for small items' },
  { type: 'car', icon: Car, label: 'Car', desc: 'Medium packages' },
  { type: 'van', icon: Truck, label: 'Van', desc: 'Large items' },
  { type: 'truck', icon: Truck, label: 'Truck', desc: 'Bulk / heavy loads' },
];

const SHEET_COLLAPSED = 160;
// Open sheet height (% of the screen): tall enough to show the whole form.
const SHEET_OPEN_VH = 66;
// Collapsed height once both pickup and drop-off are chosen: route summary + Confirm.
const ROUTE_PEEK_PX = 232;
const openSheetPx = () => Math.round(window.innerHeight * SHEET_OPEN_VH / 100);

const ITEM_CATEGORIES: { id: string; label: string; icon: typeof Smartphone; hint: string }[] = [
  { id: 'electronics', label: 'Electronics', icon: Smartphone, hint: 'e.g. phone, charger, laptop' },
  { id: 'grocery', label: 'Grocery', icon: ShoppingBasket, hint: 'e.g. 2 bags of rice, vegetables' },
  { id: 'clothing', label: 'Clothing', icon: Shirt, hint: 'e.g. 3 shirts, shoes' },
  { id: 'documents', label: 'Documents', icon: FileText, hint: 'e.g. contracts, certificates, invoices' },
  { id: 'others', label: 'Others', icon: Package, hint: 'e.g. gifts, keys, personal belongings' },
];
// Navbar is h-16 = 4rem. We use 4.5rem to give a little breathing room.
const NAV_HEIGHT_REM = 4.5;

// In-page booking phases — the customer never leaves this screen:
// form → searching → rider_responding → just_assigned → assigned  (instant orders)
// (rider_responding is a sub-state of searching; reverts back to searching
// if that rider backs out without accepting. just_assigned is a brief,
// few-second confirmation before settling into the tracking-style assigned view.)
// form → scheduled             (scheduled orders)
type BookPhase = 'form' | 'searching' | 'rider_responding' | 'just_assigned' | 'assigned' | 'scheduled' | 'no_riders' | 'no_riders_scheduled';

export default function Book() {
  const dk = useThemeStore(s => s.theme === 'dark');
  const { user, getRiders } = useAuthStore();
  const { orders, createOrder, cancelOrder } = useOrderStore();
  const { priceRules, pricingMode, manualOverrides } = useContentStore();
  const navigate = useNavigate();

  const [pickup, setPickup] = useState<{ lat: number; lng: number; address: string } | null>(null);
  const [dropoff, setDropoff] = useState<{ lat: number; lng: number; address: string } | null>(null);
  const [vehicle, setVehicle] = useState<VehicleType>('motorcycle');
  const [desc, setDesc] = useState('');
  const [itemCategory, setItemCategory] = useState('');
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [showItemNotice, setShowItemNotice] = useState(false);
  const [phone, setPhone] = useState(user?.phone || '');
  const [pinMode, setPinMode] = useState<'pickup' | 'dropoff' | null>(null);
  const [sheetOpen, setSheetOpen] = useState(true);
  const [focusTarget, setFocusTarget] = useState<{ lat: number; lng: number; key: number; bottomPadding?: number } | null>(null);
  const [showBreakdown, setShowBreakdown] = useState(false);
  const [customerGps, setCustomerGps] = useState<{ lat: number; lng: number } | null>(null);

  useEffect(() => {
    if (!navigator.geolocation) return;
    const watch = navigator.geolocation.watchPosition(
      ({ coords }) => {
        if (Number.isFinite(coords.latitude) && Number.isFinite(coords.longitude)) setCustomerGps({ lat: coords.latitude, lng: coords.longitude });
      },
      () => { /* location is optional; booking still works without it */ },
      { enableHighAccuracy: true, maximumAge: 15000, timeout: 10000 },
    );
    return () => navigator.geolocation.clearWatch(watch);
  }, []);

  // ── Booking phase state ─────────────────────────────────────────
  const [phase, setPhase] = useState<BookPhase>('form');
  const [orderId, setOrderId] = useState('');
  const [orderType, setOrderType] = useState<OrderType>('instant');
  const [scheduleAt, setScheduleAt] = useState('');

  // Lock body scroll
  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = ''; };
  }, []);

  // ── Back button intercept ────────────────────────────────────────
  // One history entry per open sheet. Device back (Android, and the iPhone edge
  // swipe) first closes the sheet; the next back leaves the page. Closing the sheet
  // with its own button removes that entry, so back never does nothing.
  const sheetEntryRef = useRef(false);
  const pendingBackRef = useRef(0);
  useEffect(() => {
    if (sheetOpen && !sheetEntryRef.current) {
      window.history.pushState({ sheetOpen: true }, '');
      sheetEntryRef.current = true;
    } else if (!sheetOpen && sheetEntryRef.current) {
      sheetEntryRef.current = false;
      pendingBackRef.current += 1;
      window.history.back();
    }
  }, [sheetOpen]);

  useEffect(() => {
    const handler = () => {
      if (pendingBackRef.current > 0) { pendingBackRef.current -= 1; return; }
      if (sheetEntryRef.current) {
        // Device back used up the sheet's entry: collapse the sheet, stay on the page.
        sheetEntryRef.current = false;
        setSheetOpen(false);
      }
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
  }, []);

  // ── Live order + rider data (reactive — refreshes on any change) ─
  const activeOrder = orders.find(o => o.id === orderId);
  const riders = getRiders();
  const onlineRiders = riders.filter(r => r.status === 'approved' && r.availability === 'online' && r.location);
  const availableVehicleTypes = Array.from(new Set(onlineRiders.map(r => r.vehicleType)));
  const assignedRider = activeOrder?.riderId
    ? riders.find(r => r.id === activeOrder.riderId)
    : undefined;

  // ── Poll the order status while searching (every 2 s). As soon as
  //    a rider accepts, transition to the "assigned" panel. Also tracks
  //    respondingRiderId so the customer sees "rider is responding" the
  //    moment a rider opens the order, reverting back to plain
  //    "searching" if that rider backs out without accepting. ────────
  useEffect(() => {
    if ((phase !== 'searching' && phase !== 'rider_responding') || !orderId) return;
    const check = () => {
      const o = useOrderStore.getState().orders.find(x => x.id === orderId);
      if (!o) return;
      if (o.status === 'accepted') {
        setPhase('just_assigned');
        setSheetOpen(true);
        // Brief confirmation moment, then actually move into the
        // full tracking view automatically — matches the short
        // "Driver assigned" flash Yango/Bolt show before dropping into
        // live tracking. (Previously this only flipped an internal
        // phase flag with no visible change — the assigned screen looks
        // identical either way, so nothing appeared to happen. Navigating
        // is the actual "settle into tracking" behavior.)
        setTimeout(() => navigate('/track?id=' + orderId), 3000);
      } else if (o.status === 'cancelled') {
        // Auto-cancelled with no riders? Show the right message per
        // reason. User-cancelled orders just go back to the form.
        if (o.cancelReason === 'no_riders_available') {
          setPhase('no_riders');
          setSheetOpen(true);
        } else if (o.cancelReason === 'no_riders_available_scheduled') {
          setPhase('no_riders_scheduled');
          setSheetOpen(true);
        } else {
          resetForm();
        }
      } else if (o.respondingRiderId) {
        if (phase !== 'rider_responding') setPhase('rider_responding');
      } else if (phase === 'rider_responding') {
        // The reviewing rider backed out without accepting or declining —
        // fall back to plain "searching" rather than staying stuck.
        setPhase('searching');
      }
    };
    const iv = setInterval(check, 2000);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, orderId]);

  // ── Staged dispatch: while nobody accepts, widen the ringing window
  //    to the next-closest riders every ~15 seconds ──────────────────
  useEffect(() => {
    if ((phase !== 'searching' && phase !== 'rider_responding') || !orderId) return;
    const iv = setInterval(() => {
      useOrderStore.getState().expandOrderDispatch(orderId);
    }, 15000);
    return () => clearInterval(iv);
  }, [phase, orderId]);

  // Keep the map visible while a rider is being found. The previous
  // behaviour expanded the mobile sheet to the full viewport as soon as
  // live sync changed the order to "searching", which covered the MapLibre
  // map and made it look like the map had stopped rendering. The collapsed
  // status bar still gives the customer the live state and can be tapped for
  // the full details.
  useEffect(() => {
    if (phase === 'searching') setSheetOpen(false);
  }, [phase]);

  const resetForm = useCallback(() => {
    setPhase('form');
    setOrderId('');
    setScheduleAt('');
    setOrderType('instant');
  }, []);

  const distance = pickup && dropoff ? calculateDistance(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng) : 0;

  // Both places chosen: the sheet drops down so the whole route shows.
  // (Done on the pin screen raises it again; see the Done button.)
  const routeReady = !!(pickup && dropoff);
  const routeReadyRef = useRef(false);
  useEffect(() => {
    if (routeReady && !routeReadyRef.current && phase === 'form') setSheetOpen(false);
    routeReadyRef.current = routeReady;
  }, [routeReady, phase]);
  const sheetCollapsedPx = routeReady && phase === 'form' ? ROUTE_PEEK_PX : SHEET_COLLAPSED;
  const fuelPrice = useFuelPriceStore(s => s.pricePerLitre);
  const dieselPrice = useFuelPriceStore(s => s.dieselPricePerLitre);
  const fuelPrices = { petrol: fuelPrice, diesel: dieselPrice };
  // Discount from the manager's settings. Counts every booking this customer has made
  // (cancelled ones too). The server count is used when it loads; the local list is the fallback.
  const discountSettings = useDiscountStore(s => s.settings);
  const [serverBookingCount, setServerBookingCount] = useState<number | null>(null);
  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    syncService.countCustomerBookings(user.id).then(n => { if (!cancelled) setServerBookingCount(n); });
    return () => { cancelled = true; };
  }, [user?.id]);
  const localBookingCount = user ? orders.filter(o => o.customerId === user.id).length : 0;
  const bookingCount = Math.max(serverBookingCount ?? 0, localBookingCount);
  const discountPct = user ? discountPercentFor(bookingCount, discountSettings) : 0;
  const pricing = distance > 0 ? calculatePrice(distance, vehicle, priceRules, manualOverrides, pricingMode, fuelPrices, discountPct) : null;
  const fuelEst = distance > 0 ? estimateFuelCost(distance, vehicle, fuelPriceFor(vehicle, fuelPrices)) : 0;

  useEffect(() => {
    if (availableVehicleTypes.length > 0 && !availableVehicleTypes.includes(vehicle)) {
      setVehicle(availableVehicleTypes[0]);
    }
  }, [availableVehicleTypes.join('|'), vehicle]);

  const priceForVehicle = useCallback((vt: VehicleType) => {
    if (distance <= 0) return null;
    return calculatePrice(distance, vt, priceRules, manualOverrides, pricingMode, { petrol: fuelPrice, diesel: dieselPrice }, discountPct);
  }, [distance, priceRules, manualOverrides, pricingMode, fuelPrice, dieselPrice, discountPct]);

  const handleMapClick = useCallback((lat: number, lng: number) => {
    if (pinMode !== 'pickup' && pinMode !== 'dropoff') return;
    const setPoint = pinMode === 'pickup' ? setPickup : setDropoff;
    // Store the exact dropped point straight away. The address lookup runs
    // afterwards and only updates the label if this is still the latest point,
    // so a slow lookup can never move the pin back to an earlier spot.
    setPoint({ lat, lng, address: `${lat.toFixed(5)}, ${lng.toFixed(5)}` });
    reverseGeocode(lat, lng).then(addr => {
      setPoint(prev => (prev && prev.lat === lat && prev.lng === lng ? { ...prev, address: addr } : prev));
    });
  }, [pinMode]);

  // Minimum schedulable time: 15 minutes from now (for datetime-local)
  const minSchedule = (() => {
    const d = new Date(Date.now() + 15 * 60000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  })();

  const selectedCategory = ITEM_CATEGORIES.find(c => c.id === itemCategory);
  const itemDescription = [selectedCategory?.label, desc.trim()].filter(Boolean).join(': ');

  const handleBook = () => {
    if (!pickup || !dropoff || !user) { navigate('/auth/login'); return; }

    let scheduledFor: number | undefined;
    if (orderType === 'scheduled') {
      scheduledFor = scheduleAt ? new Date(scheduleAt).getTime() : NaN;
      if (!scheduledFor || isNaN(scheduledFor) || scheduledFor < Date.now() + 10 * 60000) {
        showToast({ title: 'Pick a future time', message: 'Choose a date & time at least 10 minutes from now.', type: 'error' });
        return;
      }
    }

    // Immediate on-screen feedback (visible on mobile without DevTools) —
    // the store then toasts success/failure once the POST resolves.
    showToast({ title: 'Creating order…', message: 'Saving your booking, please wait.', type: 'info' });

    const order = createOrder({
      customerId: user.id, customerName: user.name, customerPhone: phone || user.phone || '',
      pickup, dropoff, vehicleType: vehicle, packageDescription: itemDescription,
      orderType, scheduledFor, discountPct,
    });
    setOrderId(order.id);

    if (orderType === 'scheduled') {
      // Scheduled orders skip the searching/ringing flow entirely —
      // they post straight to riders' Available list as a Scheduled entry.
      // (Customer notification fires inside createOrder.)
      showToast({ title: '📅 Order Scheduled!', message: `${order.displayCode} — riders will see it in their available list`, type: 'success' });
      setPhase('scheduled');
    } else {
      // (Customer notification fires inside createOrder.)
      setPhase('searching');
    }
  };

  const handleCancelSearch = () => {
    cancelOrder(orderId);
    showToast({ title: 'Order Cancelled', message: 'Your booking was cancelled.', type: 'info' });
    resetForm();
  };

  // ── Markers: pickup/dropoff + live ambient layer of online riders ─
  // Strict gate: riders with null/missing/malformed locations are dropped
  // here so a NaN coordinate never reaches MapView -> LngLat (crash).
  const markers = [
    ...(pickup && Number.isFinite(pickup.lat) && Number.isFinite(pickup.lng) ? [{ lat: pickup.lat, lng: pickup.lng, color: '#10B981', popup: 'Pickup: ' + pickup.address, icon: 'pickup' as const }] : []),
    ...(dropoff && Number.isFinite(dropoff.lat) && Number.isFinite(dropoff.lng) ? [{ lat: dropoff.lat, lng: dropoff.lng, color: '#C41E1E', popup: 'Drop-off: ' + dropoff.address, icon: 'dropoff' as const }] : []),
    ...(customerGps ? [{ lat: customerGps.lat, lng: customerGps.lng, color: '#2563EB', popup: 'Your current location', icon: 'rider' as const }] : []),
    // Online riders' live locations — bike icons, no popup, no route.
    ...onlineRiders
      .filter(r => r.location && Number.isFinite(r.location.lat) && Number.isFinite(r.location.lng))
      .map(r => ({
        lat: r.location!.lat, lng: r.location!.lng, color: '#F59E0B', icon: 'bike' as const,
      })),
  ];
  const route = pickup && dropoff
    ? [[pickup.lat, pickup.lng] as [number, number], [dropoff.lat, dropoff.lng] as [number, number]]
    : undefined;

  // ── Sheet handle swipe detection ─────────────────────────────────
  // Simple touch-based swipe on the handle row only. No framer-motion
  // drag, no dragControls, no dragConstraints.
  const handleRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = handleRef.current;
    if (!el) return;

    let startY = 0;

    const onTouchStart = (e: TouchEvent) => {
      startY = e.touches[0].clientY;
    };

    const onTouchEnd = (e: TouchEvent) => {
      const endY = e.changedTouches[0].clientY;
      const delta = endY - startY;
      if (delta > 40) {
        // Swiped down
        setSheetOpen(false);
      } else if (delta < -40) {
        // Swiped up
        setSheetOpen(true);
      }
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchend', onTouchEnd);
    };
  }, []);

  // ── "Use your current location" handlers ─────────────────────────
  // ── Picked places: the map flies to the chosen place, above the sheet ──
  const focusOn = useCallback((lat: number, lng: number, sheetWillBeOpen = true) => {
    const isDesktop = typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches;
    setFocusTarget({ lat, lng, key: Date.now(), bottomPadding: isDesktop ? 0 : sheetWillBeOpen ? openSheetPx() : ROUTE_PEEK_PX });
  }, []);
  const selectPickup = useCallback((v: { lat: number; lng: number; address: string }) => {
    setPickup(v); setPinMode(null); focusOn(v.lat, v.lng, !dropoff);
  }, [focusOn, dropoff]);
  const selectDropoff = useCallback((v: { lat: number; lng: number; address: string }) => {
    setDropoff(v); setPinMode(null); focusOn(v.lat, v.lng, !pickup);
  }, [focusOn, pickup]);

  const handleUseLocationPickup = useCallback(() => {
    if (!navigator.geolocation) {
      showToast({ title: 'Unavailable', message: 'Geolocation is not supported by your browser', type: 'error' });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const { latitude, longitude } = pos.coords;
        const address = await reverseGeocode(latitude, longitude);
        setPickup({ lat: latitude, lng: longitude, address });
        focusOn(latitude, longitude);
      },
      () => {
        showToast({ title: 'Location denied', message: 'Please allow location access in your browser settings', type: 'error' });
      },
      { enableHighAccuracy: true },
    );
  }, []);

  const handleUseLocationDropoff = useCallback(() => {
    if (!navigator.geolocation) {
      showToast({ title: 'Unavailable', message: 'Geolocation is not supported by your browser', type: 'error' });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const { latitude, longitude } = pos.coords;
        const address = await reverseGeocode(latitude, longitude);
        setDropoff({ lat: latitude, lng: longitude, address });
        focusOn(latitude, longitude);
      },
      () => {
        showToast({ title: 'Location denied', message: 'Please allow location access in your browser settings', type: 'error' });
      },
      { enableHighAccuracy: true },
    );
  }, []);

  // ── Pin-drop handlers (collapse sheet + toggle pin mode) ─────────
  const handlePinPickup = useCallback(() => {
    setPinMode(pinMode === 'pickup' ? null : 'pickup');
    setSheetOpen(false);
  }, [pinMode]);

  const handlePinDropoff = useCallback(() => {
    setPinMode(pinMode === 'dropoff' ? null : 'dropoff');
    setSheetOpen(false);
  }, [pinMode]);

  const inp = cn(
    'w-full px-4 py-3 rounded-xl text-sm border transition',
    dk ? 'bg-surface-dark-3 border-white/10 text-white placeholder:text-white/30'
       : 'bg-white border-surface-light-3 text-text-light placeholder:text-surface-light-3',
  );

  // ── Shared form content (booking layout: pickup & drop-off, items, vehicle,
  //    fare, then the confirm button) ─────────────────────────────────
  const cardCls = cn('rounded-2xl border p-3', dk ? 'bg-surface-dark-3/60 border-white/5' : 'bg-white border-surface-light-3');
  const sectionTitle = cn('text-sm font-bold', dk ? 'text-white' : 'text-text-light');

  const pickupRow = (
    <div className="flex items-center gap-3">
      <div className="w-9 h-9 rounded-full bg-success/15 flex items-center justify-center shrink-0">
        <MapPin size={17} className="text-success" />
      </div>
      <div className="flex-1 min-w-0">
        <LocationSearch
          hideLabel label="Pickup Location" value={pickup?.address || ''}
          onSelect={selectPickup} placeholder="Enter pickup location"
          onPinClick={handlePinPickup} pinActive={pinMode === 'pickup'}
          onUseCurrentLocation={handleUseLocationPickup}
          nearby={customerGps ?? undefined}
        />
      </div>
    </div>
  );

  const dropoffRow = (
    <div className="flex items-center gap-3">
      <div className="w-9 h-9 rounded-full bg-danger/15 flex items-center justify-center shrink-0">
        <MapPin size={17} className="text-danger" />
      </div>
      <div className="flex-1 min-w-0">
        <LocationSearch
          hideLabel label="Drop-off Location" value={dropoff?.address || ''}
          onSelect={selectDropoff} placeholder="Enter drop-off location"
          onPinClick={handlePinDropoff} pinActive={pinMode === 'dropoff'}
          onUseCurrentLocation={handleUseLocationDropoff}
          nearby={customerGps ?? undefined}
        />
      </div>
    </div>
  );

  const formContent = (
    <>
      {/* Book Now / Schedule for Later toggle */}
      <div className={cn('grid grid-cols-2 gap-1 p-1 rounded-xl', dk ? 'bg-surface-dark-3' : 'bg-surface-light-2')}>
        <button type="button" onClick={() => setOrderType('instant')}
          className={cn('flex items-center justify-center gap-1.5 py-2.5 rounded-full text-sm font-bold transition',
            orderType === 'instant' ? 'bg-brand text-white shadow' : dk ? 'text-white/50 hover:text-white/80' : 'text-text-light-2 hover:text-text-light')}>
          <Zap size={15} /> Book Now
        </button>
        <button type="button" onClick={() => setOrderType('scheduled')}
          className={cn('flex items-center justify-center gap-1.5 py-2.5 rounded-full text-sm font-bold transition',
            orderType === 'scheduled' ? 'bg-brand text-white shadow' : dk ? 'text-white/50 hover:text-white/80' : 'text-text-light-2 hover:text-text-light')}>
          <Calendar size={15} /> Schedule for Later
        </button>
      </div>

      {orderType === 'scheduled' && (
        <div>
          <label className={cn('text-sm font-semibold mb-1.5 block', dk ? 'text-white/70' : 'text-text-light-2')}>Delivery Date & Time</label>
          <input type="datetime-local" value={scheduleAt} min={minSchedule}
            onChange={e => setScheduleAt(e.target.value)} className={inp} />
          <p className={cn('text-xs mt-1.5', dk ? 'text-white/30' : 'text-surface-light-3')}>
            Riders will see this order in their available list — no instant dispatch.
          </p>
        </div>
      )}

      <section className="space-y-2">
        <h3 className={sectionTitle}>Pickup &amp; Drop-off</h3>
        <div className={cardCls}>
          {pickupRow}
          <div className={cn('ml-12 my-3 border-t', dk ? 'border-white/5' : 'border-surface-light-2')} />
          {dropoffRow}
        </div>
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className={sectionTitle}>Items to Deliver</h3>
          <button type="button" onClick={() => setShowItemNotice(v => !v)} aria-expanded={showItemNotice}
            aria-label="Delivery notice" title="Delivery notice"
            className={cn('w-8 h-8 rounded-full flex items-center justify-center transition',
              dk ? 'text-white/50 hover:bg-white/5' : 'text-text-light-2 hover:bg-surface-light-2')}>
            <Info size={18} />
          </button>
        </div>
        {showItemNotice && (
          <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}
            className={cn('p-4 rounded-xl border text-xs leading-relaxed space-y-2',
              dk ? 'bg-surface-dark-3/80 border-white/5 text-white/70' : 'bg-surface-light-2 border-surface-light-3 text-text-light-2')}>
            <p className={cn('font-bold uppercase tracking-wide', dk ? 'text-white' : 'text-text-light')}>Please note</p>
            <p>Delivery Boys handles all orders with reasonable care. Prices may vary due to item value and weight.</p>
            <p>However, we are not responsible for spillage or damage resulting from improper packaging of food items by the sender.</p>
            <p>Any delivery-related damage or spillage should be reported immediately for review.</p>
          </motion.div>
        )}
        <div className={cardCls}>
          <button type="button" onClick={() => setCategoryOpen(v => !v)} aria-expanded={categoryOpen}
            className="w-full flex items-center gap-3 text-left">
            <div className="w-10 h-10 rounded-xl bg-orange-100 flex items-center justify-center shrink-0">
              {selectedCategory
                ? <selectedCategory.icon size={20} className="text-orange-500" />
                : <Package size={20} className="text-orange-500" />}
            </div>
            <span className={cn('flex-1 min-w-0 text-sm font-semibold', dk ? 'text-white' : 'text-text-light')}>
              {selectedCategory ? selectedCategory.label : 'Choose item category'}
            </span>
            {selectedCategory
              ? <span className="text-xs font-bold text-success">Change</span>
              : <ChevronDown size={18} className={dk ? 'text-white/40' : 'text-text-light-2'} />}
          </button>
          {categoryOpen && (
            <div className="grid grid-cols-2 gap-2 mt-3">
              {ITEM_CATEGORIES.map(c => {
                const selected = itemCategory === c.id;
                return (
                  <button key={c.id} type="button"
                    onClick={() => { setItemCategory(c.id); setCategoryOpen(false); }}
                    className={cn('flex flex-col items-start gap-1.5 p-3 rounded-xl border text-left transition',
                      selected ? 'border-brand bg-brand/10'
                        : dk ? 'border-white/5 hover:border-white/10' : 'border-surface-light-3 hover:border-brand/40')}>
                    <c.icon size={18} className={selected ? 'text-brand' : dk ? 'text-white/60' : 'text-text-light-2'} />
                    <span className={cn('text-xs font-bold', selected ? 'text-brand' : dk ? 'text-white' : 'text-text-light')}>{c.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {selectedCategory && (
          <input value={desc} onChange={e => setDesc(e.target.value)} placeholder={`Describe it (${selectedCategory.hint})`}
            className={inp} />
        )}
      </section>

      <section className="space-y-2">
        <h3 className={sectionTitle}>Vehicle</h3>
        {availableVehicleTypes.length === 0 && (
          <p className={cn('rounded-2xl border px-4 py-3 text-sm', dk ? 'border-white/10 text-white/50' : 'border-surface-light-3 text-text-light-2')}>
            No approved riders are online right now. Vehicle options will appear when a rider becomes available.
          </p>
        )}
        <div className="grid grid-cols-4 gap-2">
          {vehicles.filter(v => availableVehicleTypes.includes(v.type)).map(v => {
            const selected = vehicle === v.type;
            return (
              <button key={v.type} type="button" onClick={() => setVehicle(v.type)}
                className={cn('flex flex-col items-center gap-1 py-3 rounded-2xl border text-xs font-semibold transition',
                  selected ? 'border-brand bg-brand/10 text-brand'
                    : dk ? 'border-white/5 text-white/60 hover:border-white/10' : 'border-surface-light-3 text-text-light-2 hover:border-surface-light-3')}>
                <v.icon size={20} />
                {v.label}
              </button>
            );
          })}
        </div>
      </section>

      <section className="space-y-2">
        <h3 className={sectionTitle}>Contact Phone</h3>
        <input value={phone} onChange={e => setPhone(e.target.value)} placeholder="Your phone number" className={inp} />
      </section>

      <div className={cn(cardCls, 'flex items-center justify-between p-4')}>
        <div>
          <p className={cn('text-xs', dk ? 'text-white/50' : 'text-text-light-2')}>Estimated Fare</p>
          <p className={cn('text-xl font-extrabold', dk ? 'text-white' : 'text-text-light')}>
            {pricing ? formatCurrency(pricing.breakdown.total) : 'Choose pickup and drop-off'}
          </p>
          {pricing && pricing.breakdown.discountPct ? (
            <p className="text-xs font-semibold text-success">
              <span className="line-through opacity-60">{formatCurrency(pricing.breakdown.total + (pricing.breakdown.discountAmount ?? 0))}</span>
              {' '}· {pricing.breakdown.discountPct}% discount applied
            </p>
          ) : null}
        </div>
        {pricing && (
          <button type="button" onClick={() => setShowBreakdown(v => !v)} aria-expanded={showBreakdown}
            aria-label="Show price breakdown"
            className={cn('w-10 h-10 rounded-full flex items-center justify-center transition',
              dk ? 'text-white/50 hover:bg-white/5' : 'text-text-light-2 hover:bg-surface-light-2')}>
            <Info size={18} />
          </button>
        )}
      </div>

      {pricing && showBreakdown && (
        <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}
          className={cn('p-4 rounded-xl border space-y-1.5 text-sm', dk ? 'bg-surface-dark-3/80 border-white/5' : 'bg-surface-light-2 border-surface-light-3')}>
          <div className="flex justify-between">
            <span className={dk ? 'text-white/50' : 'text-text-light-2'}>Distance</span>
            <span className={cn('font-semibold', dk ? 'text-white' : 'text-text-light')}>{formatDistance(distance)}</span>
          </div>
          {pricing.breakdown.discountPct ? (
            <div className="flex justify-between text-success font-semibold">
              <span>Discount ({pricing.breakdown.discountPct}%)</span>
              <span>−{formatCurrency(pricing.breakdown.discountAmount ?? 0)}</span>
            </div>
          ) : null}
          <div className="flex justify-between">
            <span className={dk ? 'text-white/50' : 'text-text-light-2'}>Rider pay</span>
            <span className={dk ? 'text-white/70' : 'text-text-light-2'}>{formatCurrency(pricing.breakdown.riderPay ?? pricing.breakdown.baseFare)}</span>
          </div>
          <div className="flex justify-between">
            <span className={dk ? 'text-white/50' : 'text-text-light-2'}>Fuel</span>
            <span className={dk ? 'text-white/70' : 'text-text-light-2'}>{formatCurrency(pricing.breakdown.fuelCost)}</span>
          </div>
          <div className="flex justify-between">
            <span className={dk ? 'text-white/50' : 'text-text-light-2'}>Service fee</span>
            <span className={dk ? 'text-white/70' : 'text-text-light-2'}>{formatCurrency(pricing.breakdown.serviceFee ?? 0)}</span>
          </div>
        </motion.div>
      )}
    </>
  );

  const confirmButton = (
    <button onClick={handleBook} disabled={!pickup || !dropoff}
      className={cn(
        'w-full py-4 rounded-full font-bold text-base transition flex items-center justify-center gap-2',
        pickup && dropoff
          ? (dk ? 'bg-white text-gray-900 hover:bg-white/90' : 'bg-gray-900 text-white hover:bg-gray-800')
          : dk ? 'bg-surface-dark-3 text-white/20 cursor-not-allowed' : 'bg-surface-light-3 text-surface-light-3 cursor-not-allowed',
      )}>
      {!user
        ? 'Sign In to Book'
        : orderType === 'scheduled'
          ? <><Calendar size={18} /> Schedule Delivery</>
          : <>Confirm &amp; Book <ArrowRight size={18} /></>
      }
    </button>
  );

  // ── Searching-for-riders panel (in-page, no navigation) ──────────
  // Doubles as the "rider is responding" sub-state: same shell, swapped
  // copy/animation so the transition feels continuous rather than
  // jumping to a different screen when a rider opens the order.
  const isResponding = phase === 'rider_responding';
  const searchingContent = (
    <div className="flex flex-col items-center text-center py-8 space-y-5">
      <div className="relative w-28 h-28">
        <div className={cn('absolute inset-0 rounded-full animate-ping', isResponding ? 'bg-success/20' : 'bg-brand/20')} />
        <div className={cn('absolute inset-2.5 rounded-full animate-pulse', isResponding ? 'bg-success/25' : 'bg-brand/25')} />
        <div className={cn('absolute inset-5 rounded-full flex items-center justify-center shadow-lg',
          isResponding ? 'bg-success shadow-success/30' : 'bg-brand shadow-brand/30')}>
          <Bike size={30} className="text-white" />
        </div>
      </div>
      <div>
        <h2 className={cn('text-xl font-extrabold', dk ? 'text-white' : 'text-text-light')}>
          {isResponding ? 'A rider is responding…' : 'Searching for riders…'}
        </h2>
        <p className={cn('text-sm mt-1', dk ? 'text-white/50' : 'text-text-light-2')}>
          {isResponding
            ? 'Reviewing your order now — hang tight'
            : <>Order <span className="font-bold text-brand">{activeOrder?.displayCode || orderId}</span> · notifying nearby riders</>}
        </p>
      </div>
      {!isResponding && (
        <p className={cn('text-xs flex items-center gap-1.5', dk ? 'text-white/40' : 'text-surface-light-3')}>
          <span className="w-1.5 h-1.5 rounded-full bg-brand animate-pulse" />
          {onlineRiders.length} rider{onlineRiders.length === 1 ? '' : 's'} online right now
        </p>
      )}
      <button onClick={handleCancelSearch}
        className={cn('flex items-center gap-1.5 px-6 py-2.5 rounded-xl text-sm font-bold border transition',
          dk ? 'border-white/10 text-white/60 hover:bg-white/5 hover:text-white' : 'border-surface-light-3 text-text-light-2 hover:bg-surface-light-2 hover:text-text-light')}>
        <X size={15} /> Cancel Booking
      </button>
    </div>
  );

  // ── Rider-assigned panel ─────────────────────────────────────────
  const assignedContent = (
    <div className="py-6 space-y-5 text-center">
      <div className="relative w-24 h-24 mx-auto">
        <div className="absolute inset-0 rounded-full bg-success/20 animate-pulse" />
        <div className="absolute inset-1 rounded-full overflow-hidden ring-4 ring-success/30">
          <RiderPhoto rider={assignedRider} alt={activeOrder?.riderName || 'Assigned rider'} className="w-full h-full object-cover" fallback={
            <div className="w-full h-full bg-success flex items-center justify-center text-white text-3xl font-black">
              {activeOrder?.riderName?.[0] || 'R'}
            </div>
          } />
        </div>
      </div>
      <div>
        <p className="text-xs font-bold text-success uppercase tracking-widest">Rider Assigned</p>
        <h2 className={cn('text-2xl font-extrabold mt-1', dk ? 'text-white' : 'text-text-light')}>{activeOrder?.riderName}</h2>
        <p className={cn('text-sm mt-1', dk ? 'text-white/50' : 'text-text-light-2')}>is on the way to your pickup point</p>
      </div>
      {assignedRider && (
        <div className={cn('flex items-center justify-center gap-4 text-xs', dk ? 'text-white/50' : 'text-text-light-2')}>
          <span>{assignedRider.totalDeliveries || 0} deliveries</span>
          <span className="uppercase">{assignedRider.vehiclePlate}</span>
        </div>
      )}
      <button onClick={() => navigate('/track?id=' + orderId)}
        className="w-full bg-brand text-white py-4 rounded-full font-bold hover:bg-brand-dark transition shadow-lg shadow-brand/25 flex items-center justify-center gap-2">
        View Full Tracking <ArrowRight size={18} />
      </button>
    </div>
  );

  // ── Scheduled confirmation panel ─────────────────────────────────
  const scheduledContent = (
    <div className="py-6 space-y-5 text-center">
      <motion.div initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }}
        className="w-20 h-20 rounded-full bg-success flex items-center justify-center mx-auto">
        <CheckCircle2 size={40} className="text-white" />
      </motion.div>
      <div>
        <h2 className={cn('text-2xl font-extrabold', dk ? 'text-white' : 'text-text-light')}>Order Placed!</h2>
        <p className={cn('text-sm mt-2', dk ? 'text-white/50' : 'text-text-light-2')}>
          Scheduled for{' '}
          <span className="font-bold text-brand">{formatDate(activeOrder?.scheduledFor || Date.now())}</span>
        </p>
        <p className={cn('text-xs mt-2', dk ? 'text-white/35' : 'text-surface-light-3')}>
          Order <span className="font-bold">{activeOrder?.displayCode || orderId}</span> is now visible to riders as a Scheduled delivery.
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <button onClick={resetForm}
          className="w-full bg-brand text-white py-3.5 rounded-full font-bold hover:bg-brand-dark transition shadow-lg shadow-brand/25">
          Book Another Delivery
        </button>
        <button onClick={() => navigate('/my-orders')}
          className={cn('w-full py-3.5 rounded-2xl font-bold border transition',
            dk ? 'border-white/10 text-white/70 hover:bg-white/5' : 'border-surface-light-3 text-text-light-2 hover:bg-surface-light-2')}>
          View My Orders
        </button>
      </div>
    </div>
  );

  // ── No riders available (auto-cancelled after 5 min) ─────────────
  const noRidersContent = (
    <div className="py-6 space-y-5 text-center">
      <motion.div initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }}
        className="w-20 h-20 rounded-full bg-danger/10 flex items-center justify-center mx-auto">
        <AlertTriangle size={38} className="text-danger" />
      </motion.div>
      <div>
        <h2 className={cn('text-2xl font-extrabold', dk ? 'text-white' : 'text-text-light')}>No riders available right now</h2>
        <p className={cn('text-sm mt-2 leading-relaxed', dk ? 'text-white/50' : 'text-text-light-2')}>
          Order <span className="font-bold">{activeOrder?.displayCode || orderId}</span> was cancelled because no rider accepted within 5 minutes.
          Please try again shortly.
        </p>
      </div>
      <button onClick={resetForm}
        className="w-full bg-brand text-white py-4 rounded-full font-bold hover:bg-brand-dark transition shadow-lg shadow-brand/25 flex items-center justify-center gap-2">
        Try Booking Again <ArrowRight size={18} />
      </button>
    </div>
  );

  // ── No riders for a SCHEDULED delivery (missed its window) ────────
  const noRidersScheduledContent = (
    <div className="py-6 space-y-5 text-center">
      <motion.div initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }}
        className="w-20 h-20 rounded-full bg-danger/10 flex items-center justify-center mx-auto">
        <AlertTriangle size={38} className="text-danger" />
      </motion.div>
      <div>
        <h2 className={cn('text-2xl font-extrabold', dk ? 'text-white' : 'text-text-light')}>No rider found for your scheduled delivery</h2>
        <p className={cn('text-sm mt-2 leading-relaxed', dk ? 'text-white/50' : 'text-text-light-2')}>
          We couldn't find a rider for your scheduled delivery <span className="font-bold">{activeOrder?.displayCode || orderId}</span> —
          please rebook or try again.
        </p>
      </div>
      <button onClick={resetForm}
        className="w-full bg-brand text-white py-4 rounded-full font-bold hover:bg-brand-dark transition shadow-lg shadow-brand/25 flex items-center justify-center gap-2">
        Book Another Delivery <ArrowRight size={18} />
      </button>
    </div>
  );

  const rawPanelContent =
    phase === 'form' ? formContent
    : phase === 'searching' ? searchingContent
    : phase === 'rider_responding' ? searchingContent
    : phase === 'just_assigned' ? assignedContent
    : phase === 'assigned' ? assignedContent
    : phase === 'no_riders' ? noRidersContent
    : phase === 'no_riders_scheduled' ? noRidersScheduledContent
    : scheduledContent;

  // searching and rider_responding share one key on purpose — the swap
  // between them is just a copy/color change on the same panel, so it
  // shouldn't replay a full entrance animation. Every other phase change
  // (form -> searching, searching -> assigned, ...) is a genuinely new
  // screen and gets the fade + slide.
  const panelKey =
    phase === 'searching' || phase === 'rider_responding' ? 'searching'
    : phase === 'just_assigned' || phase === 'assigned' ? 'assigned'
    : phase;

  const panelContent = (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={panelKey}
        initial={{ opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -8 }}
        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      >
        {rawPanelContent}
      </motion.div>
    </AnimatePresence>
  );

  const panelTitle =
    phase === 'form' ? 'Book a Delivery'
    : phase === 'searching' ? 'Finding Your Rider'
    : phase === 'rider_responding' ? 'Rider Responding'
    : phase === 'just_assigned' ? 'Rider Assigned'
    : phase === 'assigned' ? 'Rider Assigned'
    : phase === 'scheduled' ? 'Delivery Scheduled'
    : phase === 'no_riders_scheduled' ? 'Scheduled Delivery Unfilled'
    : 'No Riders Available';

  const panelSubtitle =
    phase === 'form' ? 'Search locations or drag the map to drop a pin'
    : phase === 'searching' ? 'Stay on this screen — we\'ll update you live'
    : phase === 'rider_responding' ? 'A rider is reviewing your order'
    : phase === 'just_assigned' ? 'Heading to your pickup point'
    : phase === 'assigned' ? 'Your rider is heading to pickup'
    : phase === 'scheduled' ? 'Your delivery is booked for later'
    : phase === 'no_riders_scheduled' ? 'Your scheduled delivery was cancelled'
    : 'Your order was cancelled automatically';

  // Collapsed mobile bar content per phase
  const routeSummary = (
    <div className="px-4 pb-4 space-y-3">
      <div className="flex items-end justify-between">
        <div>
          <p className={cn('text-xs', dk ? 'text-white/50' : 'text-text-light-2')}>Estimated Fare</p>
          <p className={cn('text-lg font-extrabold', dk ? 'text-white' : 'text-text-light')}>
            {pricing ? formatCurrency(pricing.breakdown.total) : '—'}
          </p>
        </div>
        <p className={cn('text-xs font-semibold', dk ? 'text-white/50' : 'text-text-light-2')}>{formatDistance(distance)}</p>
      </div>
      {confirmButton}
    </div>
  );

  const collapsedBar = phase === 'form' && routeReady ? routeSummary : phase === 'form' ? (
    <div className="px-4 pb-3 space-y-2">
      <LocationSearch
        label="Pickup Location"
        value={pickup?.address || ''}
        onSelect={selectPickup}
        placeholder="Where to pick up?"
        onPinClick={handlePinPickup}
        pinActive={pinMode === 'pickup'}
        onUseCurrentLocation={handleUseLocationPickup}
        nearby={customerGps ?? undefined}
      />
      <button onClick={() => setSheetOpen(true)}
        className={cn('w-full flex items-center justify-center gap-1 py-2 text-xs font-semibold rounded-xl transition',
          dk ? 'text-white/40 bg-white/5' : 'text-text-light-2 bg-surface-light-2')}>
        <ChevronUp size={14} /> Tap to expand
      </button>
    </div>
  ) : (
    <button onClick={() => setSheetOpen(true)}
      className={cn('w-full px-4 pb-3 flex items-center justify-center gap-2 py-2 text-sm font-bold',
        dk ? 'text-white/70' : 'text-text-light-2')}>
      {phase === 'searching' && (<><span className="w-2 h-2 rounded-full bg-brand animate-pulse" /> Searching for riders… <ChevronUp size={14} /></>)}
      {phase === 'rider_responding' && (<><span className="w-2 h-2 rounded-full bg-success animate-pulse" /> A rider is responding… <ChevronUp size={14} /></>)}
      {(phase === 'just_assigned' || phase === 'assigned') && (<><CheckCircle2 size={15} className="text-success" /> {activeOrder?.riderName} assigned <ChevronUp size={14} /></>)}
      {phase === 'scheduled' && (<><Calendar size={15} className="text-brand" /> Scheduled <ChevronUp size={14} /></>)}
      {phase === 'no_riders' && (<><AlertTriangle size={15} className="text-danger" /> No riders available <ChevronUp size={14} /></>)}
      {phase === 'no_riders_scheduled' && (<><AlertTriangle size={15} className="text-danger" /> Scheduled delivery unfilled <ChevronUp size={14} /></>)}
    </button>
  );

  return (
    <div style={{ position: 'relative', height: '100dvh', width: '100vw', overflow: 'hidden' }}>
      {/* ── Full-screen map — no navbar offset, the navbar is hidden on
          this route entirely per the full-screen map-page convention. ── */}
      <MapView
        markers={markers}
        route={route}
        onMapClick={pinMode ? handleMapClick : undefined}
        className="absolute inset-0 z-0"
        pinDropActive={!!pinMode}
        focusTarget={focusTarget ?? undefined}
        fitBottomPadding={typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches ? 0 : routeReady ? ROUTE_PEEK_PX : openSheetPx()}
      />

      {/* ── Back button — replaces the hidden navbar's own way home.
          Hidden during pin-drop, where its own back/Done bar takes over. ── */}
      {!pinMode && (
        <button onClick={() => navigate('/')}
          aria-label="Back to home" className="absolute z-20 flex h-11 items-center gap-2 rounded-full bg-white px-3 text-sm font-semibold text-text-light-2 shadow-lg"
          style={{ top: 'calc(env(safe-area-inset-top, 0px) + 12px)', left: 12 }}>
          <ArrowLeftIcon size={20} />
          <span className="hidden sm:inline">Back</span>
        </button>
      )}

      {/* ── Pin-drop mode: sheet fully drops away (handled below via
          sheetOpen forced false) to reveal the complete map, with a
          "Done" button and a back button — not the floating label alone
          that used to sit on top of a partially-visible sheet. ────── */}
      {pinMode && (
        <>
          <div className="absolute z-20 flex items-center gap-3"
            style={{ top: 'calc(env(safe-area-inset-top, 0px) + 12px)', left: 12, right: 12 }}>
            <button onClick={() => { setPinMode(null); setSheetOpen(true); }}
              className="w-11 h-11 rounded-full bg-white shadow-lg flex items-center justify-center text-text-light-2 shrink-0">
              <ArrowLeftIcon size={20} />
            </button>
            <div className={cn(
              'flex-1 text-center px-4 py-2.5 rounded-full text-sm font-semibold shadow-lg',
              pinMode === 'pickup' ? 'bg-success text-white' : 'bg-brand text-white',
            )}>
              Drag map to set {pinMode === 'pickup' ? 'pickup' : 'drop-off'}
            </div>
          </div>
          <div className="absolute z-20 left-4 right-4" style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 16px)' }}>
            <button onClick={() => { setPinMode(null); setSheetOpen(true); }}
              className="w-full bg-brand text-white py-4 rounded-full font-bold text-base shadow-xl shadow-brand/30">
              Done
            </button>
          </div>
        </>
      )}

      {/* ══ DESKTOP: floating panel (lg: and up) ════════════════ */}
      <div className={cn('hidden lg:flex absolute left-6 bottom-6 z-10 w-[400px] flex-col transition-opacity',
        pinMode ? 'opacity-0 pointer-events-none' : 'opacity-100')}
        style={{ top: 'calc(env(safe-area-inset-top, 0px) + 80px)' }}>
        <div className={cn(
          'flex-1 min-h-0 rounded-2xl shadow-2xl border flex flex-col overflow-hidden',
          dk ? 'bg-surface-dark-2/95 border-white/5 glass' : 'bg-white/95 border-surface-light-3 glass',
        )}>
          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            {phase !== 'form' && (
              <div className="mb-1">
                <h1 className={cn('text-xl font-extrabold', dk ? 'text-white' : 'text-text-light')}>{panelTitle}</h1>
                <p className={cn('text-xs mt-0.5', dk ? 'text-white/40' : 'text-text-light-2')}>{panelSubtitle}</p>
              </div>
            )}
            {panelContent}
          </div>
          {phase === 'form' && (
            <div className={cn('p-4 border-t shrink-0', dk ? 'border-white/5' : 'border-surface-light-2')}>
              {confirmButton}
            </div>
          )}
        </div>
      </div>

      {/* ══ MOBILE: bottom sheet (below lg:) ════════════════════ */}
      <motion.div
        className={cn(
          'lg:hidden fixed left-0 right-0 bottom-0 z-20 flex flex-col',
          'rounded-t-3xl shadow-[0_-8px_40px_rgba(0,0,0,0.25)]',
          dk ? 'bg-surface-dark-2 border-t border-white/5' : 'bg-white border-t border-surface-light-3',
        )}
        animate={{
          height: pinMode ? '0px' : sheetOpen ? `${SHEET_OPEN_VH}dvh` : `${sheetCollapsedPx}px`,
          opacity: pinMode ? 0 : 1,
        }}
        style={{ pointerEvents: pinMode ? 'none' : 'auto' }}
        transition={{ type: 'spring', damping: 30, stiffness: 300 }}
      >
        {/* Handle row — swipeable + tap-to-toggle + collapse button */}
        <div
          ref={handleRef}
          className="flex items-center justify-between px-4 pt-3 pb-1 shrink-0"
        >
          <div className="w-9" />
          <div
            className="flex-1 flex justify-center py-2 cursor-pointer"
            onClick={() => setSheetOpen(!sheetOpen)}
          >
            <div className={cn('w-10 h-1 rounded-full', dk ? 'bg-white/20' : 'bg-surface-light-3')} />
          </div>
          {sheetOpen ? (
            <button
              onClick={() => setSheetOpen(false)}
              className={cn('w-11 h-11 rounded-xl flex items-center justify-center transition shrink-0',
                dk ? 'text-white/40 hover:bg-white/5 hover:text-white/70' : 'text-surface-light-3 hover:bg-surface-light-2 hover:text-text-light-2')}
            >
              <ChevronDown size={20} />
            </button>
          ) : (
            <div className="w-9" />
          )}
        </div>

        {/* Collapsed: phase summary bar */}
        {!sheetOpen && collapsedBar}

        {/* Expanded: full panel */}
        {sheetOpen && (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="flex-1 px-4 pb-4 space-y-4 overflow-y-auto">
              {phase !== 'form' && (
                <div className="mb-1">
                  <h1 className={cn('text-lg font-extrabold', dk ? 'text-white' : 'text-text-light')}>{panelTitle}</h1>
                </div>
              )}
              {panelContent}
            </div>
            {phase === 'form' && (
              <div className={cn('p-4 border-t shrink-0', dk ? 'border-white/5' : 'border-surface-light-2')}>
                {confirmButton}
              </div>
            )}
          </div>
        )}
      </motion.div>
    </div>
  );
}
