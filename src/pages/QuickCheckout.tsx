import React, { useState, useMemo, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useTheme } from '../contexts/ThemeContext';
import { useAuth } from '../contexts/AuthContext';
import { useIsMobile } from '../hooks/use-mobile';
import { encodeCostToSecretCode } from '../lib/secretCostCode';
import { useColumnResize, ColumnResizeConfig } from '../hooks/useColumnResize';
import { useCatalog } from '../contexts/CatalogContext';
import { DisplaySettingsModal } from '../components/modals/DisplaySettingsModal';
import { mockProducts } from '../data/mockData';
import { api } from '../lib/api';
import { Product, Invoice, InvoiceItem, FlattenedProduct, InventoryProduct, Customer } from '../types/index';
import { flattenProducts, resolveImageUrl, extractGoogleDriveFileId } from '../lib/utils';
import { printInvoice } from '../components/modals/PrintInvoiceModal';
import ThermalReceiptPreview from '../components/ThermalReceiptPreview';
import { ShortcutMapOverlay, ShortcutHintsBar, CheckoutMode, InvoiceStep } from '../components/ShortcutMapOverlay';
import { CategoryHoverPreview, useCategoryHoverPreview } from '../components/categories/CategoryHoverPreview';
import { ProductFormModal } from '../components/ProductFormModal';
import ProductNameTooltip from '../components/ProductNameTooltip';
import { QuickCheckoutCartTable } from '../components/QuickCheckoutCartTable';
import { PosItem, PosCategory } from '../data/mockData';
import {
  Zap, Search, Plus, Trash2, ArrowLeft, Printer, ShoppingCart,
  Keyboard, X, Package, Calculator, Barcode, Volume2, VolumeX,
  ChevronUp, ChevronDown, RotateCcw, CreditCard, Banknote, Percent,
  ArrowRight, ArrowUp, ArrowDown, ArrowLeftIcon, CheckCircle,
  Minus, ScanLine, ChevronRight, Receipt, Sparkles, User, Building2, GripVertical,
  MoreVertical, AlertTriangle, Ruler, ArrowDownAZ, DollarSign
} from 'lucide-react';
import { toast } from 'react-toastify';
import { Wifi, WifiOff } from 'lucide-react';
import { useCheckoutLiveSync, CartStatePayload, InvoiceSavedPayload } from '../hooks/useCheckoutLiveSync';
import { calculateRelevanceScore, rankSearchResults } from '../lib/searchScoring';
import { naturalDimensionComparator, extractDimensionFromText } from '../lib/dimensionParser';

export type CategorySortOption = 'dim_asc' | 'dim_desc' | 'price_asc' | 'price_desc' | 'alpha_asc' | 'alpha_desc';

/**
 * 🌟 Helper: Detects whether a customer object or id corresponds to the Walk-in customer.
 */
export const isWalkInCustomer = (c?: { id?: string; name?: string; phone?: string } | null): boolean => {
  if (!c) return true;
  const id = (c.id || '').trim();
  const name = (c.name || '').trim().toLowerCase();
  const phone = (c.phone || '').trim();
  return (
    id === 'walk-in' ||
    id === 'default-customer' ||
    name === 'සාමාන්‍ය පාරිභෝගිකයා' ||
    name === 'සාමාන්ය පාරිභෝගිකයා' ||
    name === 'walk-in customer' ||
    name === 'walk-in' ||
    phone === '0000000000'
  );
};

interface QuickInvoiceItem extends InvoiceItem {
  originalPrice: number;
  productNameSi?: string;
  cost?: number;
  lastPrice?: number;
  salesPrice?: number;
  displayPrice?: number;
  ourPrice?: number;
  storeQty?: number;
}

// Step configuration for Quick Invoice
type QuickCheckoutStep = 'products' | 'review';
const STEPS: { key: QuickCheckoutStep; labelKey: string }[] = [
  { key: 'products', labelKey: 'invoice.stepProducts' },
  { key: 'review', labelKey: 'invoice.stepReview' },
];

// Keyboard shortcut hints
const SHORTCUTS = {
  search: 'F2',
  cart: 'F4',
  payment: 'F5',
  discount: 'F6',
  addItem: 'Enter',
  removeLastItem: 'Delete',
  checkout: 'F12',
  clear: 'Escape',
};

// Mode-specific shortcuts
const QUANTITY_SHORTCUTS = {
  increase: '->',
  decrease: '<-',
};

const CART_SHORTCUTS = {
  navUp: '↑',
  navDown: '↓',
  increaseQty: '->',
  decreaseQty: '<-',
};

import { invalidateNextInvoiceNumberCache, loadNextInvoiceNumber } from '../lib/nextInvoiceNumber';

// ── Inline quantity control helpers (for search & category popup rows) ──
// getItemCartQuantity: returns the current quantity of a product in the cart, or 0 if not present
const getItemCartQuantity = (items: QuickInvoiceItem[], productId: string): number => {
  const found = items.find(i => i.productId === productId);
  return found ? found.quantity : 0;
};

// Sanitize a productId before sending to the backend. Custom/temporary
// line items use IDs like "custom-..." that do not exist in the products
// table, so they must be nullified to avoid foreign-key integrity conflicts.
const sanitizeProductId = (productId: string | undefined | null): string | null => {
  if (!productId) return null;
  const raw = String(productId).trim();
  if (raw.startsWith('custom') || raw === 'quick-add') return null;
  return raw;
};

export const QuickCheckout: React.FC = () => {
  const { t, i18n } = useTranslation();
  const { theme } = useTheme();
  const { user: currentUser } = useAuth();
  const currentLanguage = (i18n.language || '').toLowerCase();
  const isSinhala = currentLanguage === 'si' || currentLanguage === 'sinhala';
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const isMobile = useIsMobile();

  const {
    categories,
    inventoryItems,
    isInventoryLoading,
    isCategoriesLoading,
    addInventoryItem,
    refreshCategories,
    updateInventoryItem,
  } = useCatalog();

  // Derive flattenedProducts from mockProducts once for legacy product catalog
  const [products] = useState<Product[]>(() => mockProducts);
  const flattenedProducts = useMemo(() => flattenProducts(products), [products]);

  // ── ARCHITECTURAL SAFEGUARD: ──
  // Never build a cache or dictionary keyed by product.searchKey (e.g. Map<searchKey, item>).
  // Multiple distinct products legitimately share identical searchKeys (e.g. "UNU WATHURA BATA").
  // Keying by searchKey will cause duplicate searchKey products to overwrite one another's names.
  // ── Conditional inline-edit tracking state ──
  const [editingCell, setEditingCell] = useState<{ itemId: string; field: 'salesPrice' | 'quantity' } | null>(null);
  const inlineEditInputRef = useRef<HTMLInputElement>(null);
  const [inlineEditStr, setInlineEditStr] = useState<string>('');

  // Focus and select all when entering inline edit mode
  useEffect(() => {
    if (editingCell && inlineEditInputRef.current) {
      inlineEditInputRef.current.focus();
      inlineEditInputRef.current.select();
    }
  }, [editingCell]);

  // ── In-place Edit mode via query param ──
  const editInvoiceId = searchParams.get('edit');
  const [editingInvoice, setEditingInvoice] = useState<any | null>(null);
  const [editingInvoiceLoading, setEditingInvoiceLoading] = useState(false);

  // Live preview invoice number — shows the real next sequential invoice
  // number (e.g. inva-000024) instead of the hardcoded "PREVIEW" string.
  const [dbNextInvoiceNumber, setDbNextInvoiceNumber] = useState<string>('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const nextNum = await loadNextInvoiceNumber();
        if (!cancelled && nextNum) setDbNextInvoiceNumber(nextNum);
      } catch {
        // No fake/local fallback — leave empty so the Live Preview shows the
        // honest 'PREVIEW' placeholder until a real DB value is available.
        console.warn('[QuickCheckout] Failed to fetch next invoice number from DB.');
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const previewInvoiceNumber = editingInvoice?.invoiceNumber || dbNextInvoiceNumber || undefined;

  // Fetch the invoice from the backend API when edit mode is active
  // This uses the backend's flexible resolver that handles both UUID and invoiceNumber
  useEffect(() => {
    if (!editInvoiceId) {
      setEditingInvoice(null);
      return;
    }

    let cancelled = false;
    (async () => {
      setEditingInvoiceLoading(true);
      try {
        const response = await api.get<any>(`/invoices/${encodeURIComponent(editInvoiceId)}`);
        if (!cancelled) {
          setEditingInvoice(response?.data ?? response);
        }
      } catch (err: any) {
        if (!cancelled) {
          console.warn('[QuickCheckout] Invoice not found for editing — starting fresh:', editInvoiceId, err);
          toast.info(
            `Invoice "${editInvoiceId}" not found. Starting with a fresh checkout.`,
            { autoClose: 4000 }
          );
          setEditingInvoice(null);

          navigate(window.location.pathname, { replace: true });
        }
      } finally {
        if (!cancelled) setEditingInvoiceLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [editInvoiceId, navigate]);

  // ── Hydrate state when editing an existing invoice ──
  useEffect(() => {
    if (!editingInvoice) return;

    // ORDER-PRESERVATION CONTRACT (zero-migration):
    // Map invoice items -> QuickInvoiceItem while RETAINING the exact array
    // sequence received from the API. `Array.prototype.map` visits elements in
    // ascending index order, so the resulting array mirrors the received
    // positions 1:1 and `setItems(hydratedItems)` never re-sorts or reorders.
    // The backend returns TRUE insertion order — invoice.service now stamps
    // time-sortable line-item IDs so `items: { orderBy: { id: 'asc' } }`
    // resolves to the exact cart sequence. Removed/neutralized rows
    // (quantity === 0) are filtered defensively so ghosts never reappear.
    // 🌟 Live Inventory Catalog Match: Edit mode එකේදී සජීවී Stock, Cost, සහ Last Price අගයන් Catalog එකෙන් සම්බන්ධ කිරීම
    const hydratedItems: QuickInvoiceItem[] = (editingInvoice.items || [])
      .filter((item: any) => Number(item.quantity) > 0)
      .map((item: any) => {
        // 1. Live Catalog එකෙන් අදාළ Product එක සොයාගැනීම (Strictly ID first, fallback to exact English name - NEVER searchKey)
        const matchedProduct = inventoryItems.find(
          (inv) => (item.productId && inv.id === item.productId) || inv.name.trim().toLowerCase() === String(item.productName || '').trim().toLowerCase()
        );

        const ourPrice = Number(item.unitPrice || item.salesPrice || 0);
        const dispPrice = Number(item.originalPrice || matchedProduct?.displayPrice || item.unitPrice || 0);
        
        // 2. සජීවී Cost සහ LastPrice Catalog එකෙන් ලබාගැනීම (නැතහොත් ඉන්වොයිසියේ අගය)
        const costPrice = Number(matchedProduct?.cost ?? item.cost ?? 0);
        const lastPrice = Number(matchedProduct?.lastPrice ?? item.lastPrice ?? dispPrice);
        
        // 3. සජීවී Store Quantity (Stock) අගය Catalog එකෙන් ලබාගැනීම
        const storeQtyVal = matchedProduct?.storeQty !== undefined ? Number(matchedProduct.storeQty) : undefined;

        // Sinhala name resolution:
        // Prioritize matchedProduct's updated nameSinhala over legacy nameSi or old invoice snapshot
        const resolvedSinhala = matchedProduct?.nameSinhala || matchedProduct?.nameSi || item.productNameSi || item.productName;

        return {
          id: item.id,
          productId: item.productId || matchedProduct?.id,
          productName: item.productName,
          productNameSi: resolvedSinhala,
          variantId: item.variantId,
          size: item.size,
          quantity: item.quantity,
          unitPrice: ourPrice,
          originalPrice: dispPrice,
          displayPrice: dispPrice,
          ourPrice: ourPrice,
          cost: costPrice,
          salesPrice: ourPrice,
          lastPrice: lastPrice,
          storeQty: storeQtyVal, // 🌟 මෙහිදී සජීවී Stock අගය නිවැරදිව ලැබෙන බැවින් Table එකේ අගය දිස්වේ
          total: ourPrice * item.quantity,
        };
      });
    setItems(hydratedItems);

    // Populate customer
    if (editingInvoice.customerId && editingInvoice.customerId !== 'walk-in') {
      setSelectedCustomerId(editingInvoice.customerId);
      const found = customers.find((c: any) => c.id === editingInvoice.customerId);
      setCustomerSearch(found?.name || editingInvoice.customerName || '');
    } else {
      setSelectedCustomerId('walk-in');
      setCustomerSearch('');
    }

    // Populate financial fields
    const invoiceDiscount = editingInvoice.discountValue || editingInvoice.discount || 0;
    setDiscount(invoiceDiscount);
    setReceivedAmount(editingInvoice.receivedAmount || 0);

    // Map payment method (cash/credit are the two options in QuickCheckout)
    if (editingInvoice.paymentMethod === 'cash' || editingInvoice.paymentMethod === 'credit') {
      setPaymentMethod(editingInvoice.paymentMethod);
    }

    // Toast notification
    toast.info(`Editing invoice ${editingInvoice.invoiceNumber}. ${hydratedItems.length} items loaded.`);
  }, [editingInvoice]); // eslint-disable-line react-hooks/exhaustive-deps

  const [items, setItems] = useState<QuickInvoiceItem[]>([]);
  const [productSearch, setProductSearch] = useState('');
  const [discount, setDiscount] = useState<number>(0);
  const [bulkDiscountPercent, setBulkDiscountPercent] = useState<number>(0);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showShortcutMap, setShowShortcutMap] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'credit'>('cash');

  // ── LIVE SYNC: session pairing code shared between Admin & Cashier terminals ──
  // Persisted per-browser so a terminal reconnecting (refresh / crash) rejoins
  // the same room automatically instead of losing its pairing.
const [liveSyncEnabled, setLiveSyncEnabled] = useState<boolean>(false);
  const [sessionCode, setSessionCode] = useState<string>(() => {
    try {
      return localStorage.getItem('pos_terminal_session_code') || 'SHOP';
    } catch {
      return 'SHOP';
    }
  });
  const [showSessionCodeEditor, setShowSessionCodeEditor] = useState(false);
  // ── QUADRUPLE CHECKBOX FILTER STATES ──
  // searchByKey:     match against product.searchKey  (default ON)
  // searchBarcode:   match against product.barcode    (default ON — must be strictly true by default)
  // searchByName:    match against product.name       (default OFF)
  // searchByNo:      match against product.no         (default OFF)
  const [searchByKey, setSearchByKey] = useState<boolean>(true);
  const [searchBarcode, setSearchBarcode] = useState<boolean>(true);
  const [searchByName, setSearchByName] = useState<boolean>(false);
  const [searchByNo, setSearchByNo] = useState<boolean>(true);

  // ── Search & Category Sorting State ──
  const [searchSortMode, setSearchSortMode] = useState<'relevance' | 'dimension' | 'price' | 'alphabetical'>('relevance');
  const [searchSortOrder, setSearchSortOrder] = useState<'asc' | 'desc'>('asc');
  const [categorySortMode, setCategorySortMode] = useState<CategorySortOption>('dim_asc');

  // Stepped navigation state
  const [currentStep, setCurrentStep] = useState<QuickCheckoutStep>('products');
  const [currentMode, setCurrentMode] = useState<CheckoutMode>('search');

  const [isProcessing, setIsProcessing] = useState(false);

  const applyInstantStockSync = useCallback((soldItems: QuickInvoiceItem[]) => {
    const stockDeltaById = new Map<string, number>();

    soldItems.forEach((item) => {
      const rawProductId = String(item.productId || '').trim();
      if (!rawProductId || rawProductId.startsWith('custom') || rawProductId === 'quick-add') return;

      const normalizedProductId = rawProductId.includes('__') ? rawProductId.split('__')[0] : rawProductId;
      const quantity = Number(item.quantity || 0);
      if (!normalizedProductId || !quantity) return;

      stockDeltaById.set(normalizedProductId, (stockDeltaById.get(normalizedProductId) || 0) + quantity);
    });

    stockDeltaById.forEach((quantity, productId) => {
      const currentProduct = inventoryItems.find((item) => item.id === productId);
      if (!currentProduct) return;

      updateInventoryItem(productId, {
        storeQty: Math.max(0, Number(currentProduct.storeQty || 0) - quantity),
      });
    });
  }, [inventoryItems, updateInventoryItem]);

  // Mobile-specific state
  const [mobileCartOpen, setMobileCartOpen] = useState(false);
  const [mobileSearchFocused, setMobileSearchFocused] = useState(false);
  const [swipedItemId, setSwipedItemId] = useState<string | null>(null);
  const [touchStartX, setTouchStartX] = useState<number>(0);
  const [touchDeltaX, setTouchDeltaX] = useState<number>(0);

  // Refs for keyboard navigation
  const searchInputRef = useRef<HTMLInputElement>(null);
  const discountInputRef = useRef<HTMLInputElement>(null);
  const paymentRef = useRef<HTMLDivElement>(null);
  const productListRef = useRef<HTMLDivElement>(null);
  const cartListRef = useRef<HTMLDivElement>(null);
  const cartItemsContainerRef = useRef<HTMLDivElement>(null);

  // Refs for scroll synchronization - stores refs to individual items
  const cartItemRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const productItemRefs = useRef<Map<number, HTMLElement>>(new Map());

  // Quick Add row refs and state
  const quickAddNameRef = useRef<HTMLInputElement>(null);
  const quickAddPriceRef = useRef<HTMLInputElement>(null);
  const quickAddDisplayPriceRef = useRef<HTMLInputElement>(null);
  const quickAddQtyRef = useRef<HTMLInputElement>(null);
  const [isQuickAddMode, setIsQuickAddMode] = useState(false);
  const [quickAddFocusField, setQuickAddFocusField] = useState<'name' | 'price' | 'displayPrice' | 'qty'>('name');
  const [quickAddName, setQuickAddName] = useState('');
  const [quickAddPrice, setQuickAddPrice] = useState<number>(0);
  const [quickAddDisplayPrice, setQuickAddDisplayPrice] = useState<number>(0);
  const [quickAddQty, setQuickAddQty] = useState<number>(1);

  const [showProductFormModal, setShowProductFormModal] = useState(false);
  const [selectedProductIndex, setSelectedProductIndex] = useState<number>(-1);
  const [activeMainSearchIndex, setActiveMainSearchIndex] = useState<number>(-1);
  const [selectedCartIndex, setSelectedCartIndex] = useState<number>(-1);
  const [isCartFocused, setIsCartFocused] = useState(false);
  const [isPaymentFocused, setIsPaymentFocused] = useState(false);

  // ── Categories from CatalogContext (live, database-backed) ──
  // Strict: showInQuickInvoice must be true AND sortOrder must be > 0
  // Sorted numerically by sortOrder ascending
  const quickCheckoutCategories = useMemo(() => {
    return categories
      .filter(c => c.showInQuickInvoice && c.sortOrder > 0)
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }, [categories]);

  const getCategoryDisplayName = useCallback((category?: { name?: string; nameSinhala?: string } | null, fallbackName?: string) => {
    const sinhalaName = category?.nameSinhala?.trim();
    const englishName = category?.name?.trim() || fallbackName?.trim() || '';
    if (isSinhala && sinhalaName) return sinhalaName;
    return englishName;
  }, [isSinhala]);

  // ── Category Hover Preview State ──
  const { hoverData, position: hoverPos, isVisible: isHoverVisible, showHoverPreview, hideHoverPreview } = useCategoryHoverPreview();
  const [failedCategoryImages, setFailedCategoryImages] = useState<Set<string>>(new Set());

  // ── Category Popover State ──
  const [activeCategoryPopover, setActiveCategoryPopover] = useState<string | null>(null);
  const [categoryPopoverFilter, setCategoryPopoverFilter] = useState('');
  const [categoryPopoverAnchor, setCategoryPopoverAnchor] = useState<DOMRect | null>(null);
  const categoryPopoverRef = useRef<HTMLDivElement>(null);
  const categoryPopoverInputRef = useRef<HTMLInputElement>(null);

  // ── Category Popover Draggable Position State (free-floating, viewport-safe) ──
  const POPOVER_WIDTH = 600;
  const POPOVER_HEIGHT = 560;
  const [popoverPos, setPopoverPos] = useState<{ x: number; y: number } | null>(null);
  const [isDraggingPopover, setIsDraggingPopover] = useState(false);
  const dragStartRef = useRef<{ startX: number; startY: number; posX: number; posY: number }>({
    startX: 0,
    startY: 0,
    posX: 0,
    posY: 0,
  });

  // Clamp a proposed popover position so it always stays fully inside the viewport.
  // Height is now content-driven (shrink-to-fit), so once the popover is mounted we
  // measure its real offsetHeight; before that, use a small, sensible fallback rather
  // than assuming a large fixed modal.
  const clampPopoverPosition = useCallback((x: number, y: number) => {
    const el = categoryPopoverRef.current;
    const width = el?.offsetWidth || Math.min(POPOVER_WIDTH, window.innerWidth - 32);
    const height = el?.offsetHeight || 240;
    const maxX = Math.max(16, window.innerWidth - width - 16);
    const maxY = Math.max(16, window.innerHeight - height - 16);
    return {
      x: Math.min(Math.max(x, 16), maxX),
      y: Math.min(Math.max(y, 16), maxY),
    };
  }, []);

  // Start dragging the popover from its header
  const handlePopoverDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const current = popoverPos || { x: 16, y: 16 };
    dragStartRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      posX: current.x,
      posY: current.y,
    };
    setIsDraggingPopover(true);
  }, [popoverPos]);

  // Track mouse movement / release across the whole window while dragging
  useEffect(() => {
    if (!isDraggingPopover) return;

    const handleMouseMove = (e: MouseEvent) => {
      const { startX, startY, posX, posY } = dragStartRef.current;
      const nextX = posX + (e.clientX - startX);
      const nextY = posY + (e.clientY - startY);
      setPopoverPos(clampPopoverPosition(nextX, nextY));
    };

    const handleMouseUp = () => setIsDraggingPopover(false);

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDraggingPopover, clampPopoverPosition]);

  // Re-clamp the popover if the window is resized while it's open, so it never gets stranded off-screen
  useEffect(() => {
    if (!activeCategoryPopover) return;
    const handleResize = () => {
      setPopoverPos((prev) => (prev ? clampPopoverPosition(prev.x, prev.y) : prev));
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [activeCategoryPopover, clampPopoverPosition]);

  // Fix: initial unmounted-popover spawn overflow.
  // At click time (see onClick handler above) categoryPopoverRef.current is
  // still null — the popover hasn't mounted yet — so the very first Y
  // position is computed from an *estimated* height, not the real one.
  // For medium/large category lists the estimate undershoots and the
  // popover paints partially below the viewport on the 1st open only;
  // every open after that "self-heals" because clampPopoverPosition can
  // then read the real offsetHeight from the mounted DOM node.
  //
  // This effect runs synchronously after the popover mounts/updates but
  // before the browser paints, so it can measure the *actual* rendered
  // height and snap the popover back on-screen before the user ever sees
  // an overflow — including on that first open.
  useLayoutEffect(() => {
    if (!activeCategoryPopover || !categoryPopoverRef.current) return;
    const el = categoryPopoverRef.current;
    const rect = el.getBoundingClientRect();
    const BOTTOM_MARGIN = 20;
    const TOP_MARGIN = 16;

    // Only correct if the popover actually bleeds off the bottom edge.
    if (rect.bottom > window.innerHeight - BOTTOM_MARGIN) {
      const clampedY = Math.max(TOP_MARGIN, window.innerHeight - rect.height - BOTTOM_MARGIN);
      setPopoverPos((prev) => (prev ? { ...prev, y: clampedY } : { x: rect.left, y: clampedY }));
    }
    // Re-run whenever the popover (re)opens or its content height can change
    // (filtering the list changes row count, which changes offsetHeight).
  }, [activeCategoryPopover, categoryPopoverFilter]);

  // ── Category Popover Keyboard Navigation State ──
  const [activeCategoryItemIndex, setActiveCategoryItemIndex] = useState<number>(0);
  const categoryListContainerRef = useRef<HTMLDivElement>(null);
  const activeCategoryItemRef = useRef<HTMLDivElement | null>(null);

  // ── Display Settings Modal ──
  const [showDisplaySettings, setShowDisplaySettings] = useState(false);

  // Memoized map of category -> products for the Quick Categories grid
  const categoryProductMap = useMemo(() => {
    const map = new Map<string, typeof inventoryItems>();
    inventoryItems.forEach(item => {
      if (item.productCategory) {
        const existing = map.get(item.productCategory);
        if (existing) {
          existing.push(item);
        } else {
          map.set(item.productCategory, [item]);
        }
      }
    });
    return map;
  }, [inventoryItems]);

  const quickCategoryByName = useMemo(() => {
    const map = new Map<string, (typeof quickCheckoutCategories)[number]>();
    quickCheckoutCategories.forEach((cat) => map.set(cat.name, cat));
    return map;
  }, [quickCheckoutCategories]);

  const activeCategoryEntity = useMemo(() => {
    if (!activeCategoryPopover) return null;
    return quickCategoryByName.get(activeCategoryPopover) || null;
  }, [activeCategoryPopover, quickCategoryByName]);

  // ── Customer dropdown outside-click ref ──
  const customerContainerRef = useRef<HTMLDivElement>(null);

  // ── Outside-click listener for customer dropdown ──
  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent | TouchEvent) => {
      if (customerContainerRef.current && !customerContainerRef.current.contains(event.target as Node)) {
        setCustomerOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('touchstart', handleOutsideClick);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('touchstart', handleOutsideClick);
    };
  }, []);

  // ── API-driven Customer Directory ──
  const [customers, setCustomers] = useState<any[]>([]);
  const [customersLoading, setCustomersLoading] = useState(false);

  // Load customer directory from backend on mount (Auto-select database-persisted walk-in)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setCustomersLoading(true);
      try {
        const data = await api.get<any>('/customers', { perPage: 500 });
        if (!cancelled) {
          const list = Array.isArray(data) ? data : ((data as any)?.data ?? []);
          setCustomers(list);
          const dbWalkIn = list.find((c: any) => isWalkInCustomer(c));
          if (dbWalkIn) {
            setSelectedCustomerId((prev) => {
              if (!prev || isWalkInCustomer({ id: prev })) {
                return dbWalkIn.id;
              }
              return prev;
            });
          }
        }
      } catch {
        // silently fall back to empty directory
      } finally {
        if (!cancelled) setCustomersLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const findCustomerById = useCallback((id: string) => customers.find((c: any) => c.id === id) ?? null, [customers]);

  // Customer selection state — database walk-in is default on mount
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerOpen, setCustomerOpen] = useState(false);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('default-customer');
  
  const selectedCustomerObj = useMemo(() => findCustomerById(selectedCustomerId), [findCustomerById, selectedCustomerId]);
  const isCurrentCustomerWalkIn = useMemo(() => isWalkInCustomer(selectedCustomerObj || { id: selectedCustomerId }), [selectedCustomerObj, selectedCustomerId]);

  /**
   * 🌟 Context-Aware Historical Due Calculation (Edit Mode vs. Create Mode):
   * 
   * When creating a new invoice:
   *   The customer's current `loanBalance` in the database reflects their exact historical
   *   due balance prior to this new bill.
   * 
   * When editing an existing invoice (`editInvoiceId` present):
   *   The customer's live `loanBalance` returned by the backend ALREADY includes the unpaid
   *   debt of the specific invoice currently being edited.
   *   Displaying the raw `customer.loanBalance` alongside the current invoice's total creates
   *   an artificial "double-counting" illusion (historical debt + current bill's debt, where
   *   the current bill's debt is already factored into the customer's total balance).
   * 
   * Mathematical Rectification:
   *   If editing an unpaid/pending invoice belonging to this customer, we compute:
   *     `editingInvoiceDue = Math.max(0, editingInvoice.total - editingInvoice.receivedAmount)`
   *   and subtract it:
   *     `truePreviousDue = Math.max(0, rawLoanBalance - editingInvoiceDue)`.
   *   If creating a fresh invoice:
   *     `truePreviousDue = rawLoanBalance`.
   */
  const previousDueBalance = useMemo(() => {
    if (isCurrentCustomerWalkIn || !selectedCustomerObj) return 0;

    const rawLoanBalance = Number(
      (selectedCustomerObj as any).loanBalance ?? (selectedCustomerObj as any).dueBalance ?? 0
    );
    const safeLoanBalance = isNaN(rawLoanBalance) || rawLoanBalance <= 0 ? 0 : rawLoanBalance;

    // In Edit mode, if editing an existing invoice belonging to this customer:
    if (editInvoiceId && editingInvoice) {
      const isSameCustomer = !editingInvoice.customerId || editingInvoice.customerId === selectedCustomerId;
      const statusLower = String(editingInvoice.status || '').toLowerCase().trim();
      const isPendingOrUnpaid = statusLower === 'pending' || statusLower === 'unpaid' || statusLower === 'partial' || statusLower === 'due';

      if (isSameCustomer && isPendingOrUnpaid) {
        const originalTotal = Number(editingInvoice.total || 0);
        const originalReceived = Number(editingInvoice.receivedAmount || 0);
        const editingInvoiceDue = Math.max(0, originalTotal - originalReceived);
        return Math.max(0, safeLoanBalance - editingInvoiceDue);
      }
    }

    return safeLoanBalance;
  }, [isCurrentCustomerWalkIn, selectedCustomerObj, editInvoiceId, editingInvoice, selectedCustomerId]);

  // 🌟 Dynamically fetch fresh customer record upon selection to ensure up-to-date customer loan balance
  // (which feeds into the context-aware previousDueBalance computation)
  useEffect(() => {
    if (!selectedCustomerId || isCurrentCustomerWalkIn) return;
    let active = true;
    api.get<any>(`/customers/${selectedCustomerId}`)
      .then((res) => {
        if (!active) return;
        const freshCust = res?.data ?? res;
        if (freshCust && freshCust.id) {
          setCustomers((prev) => {
            const idx = prev.findIndex((c) => c.id === freshCust.id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = { ...next[idx], ...freshCust };
              return next;
            }
            return [...prev, freshCust];
          });
        }
      })
      .catch((err) => {
        console.warn('Failed to refresh selected customer due balance:', err);
      });
    return () => { active = false; };
  }, [selectedCustomerId, isCurrentCustomerWalkIn]);

  const filteredCustomers = useMemo(
    () => customerSearch.trim()
      ? customers.filter((c: any) => c.name.toLowerCase().includes(customerSearch.toLowerCase()))
      : customers,
    [customers, customerSearch],
  );

  // ── Inline new-customer registration modal with API POST ──
  const [showNewCustomerModal, setShowNewCustomerModal] = useState(false);
  const [newCustName, setNewCustName] = useState('');
  const [newCustPhone, setNewCustPhone] = useState('');
  const [newCustEmail, setNewCustEmail] = useState('');
  const [newCustAddress, setNewCustAddress] = useState('');
  const [isSavingCustomer, setIsSavingCustomer] = useState(false);

  // ── ADD BOX live-search filter ──
  const [addCategorySearch, setAddCategorySearch] = useState('');
  const [addBoxAnchor, setAddBoxAnchor] = useState<DOMRect | null>(null);

  // ═══════════════════════════════════════════════════════════════════════════
  // STRICT 2-DECIMAL PRECISION HELPER
  // Uses Number(value.toFixed(2)) for robust nearest-neighbor rounding:
  //   1.33333... -> 1.33    1.66666... -> 1.67
  // ═══════════════════════════════════════════════════════════════════════════
  const toTwoDecimals = useCallback((value: number): number => {
    return Number(value.toFixed(2));
  }, []);

  // Helper functions for decimal-preserving quantity adjustments (rely on numeric quantity)
  const incrementQuantity = useCallback((currentQty: number): number => {
    const intPart = Math.floor(currentQty);
    const decimalPart = currentQty - intPart;
    return toTwoDecimals(intPart + 1 + decimalPart);
  }, [toTwoDecimals]);

  const decrementQuantity = useCallback((currentQty: number, minValue: number = 0.01): number => {
    const intPart = Math.floor(currentQty);
    const decimalPart = currentQty - intPart;
    const newIntPart = Math.max(0, intPart - 1);
    const newQty = newIntPart + decimalPart;
    return Math.max(minValue, newQty > 0 ? newQty : decimalPart > 0 ? toTwoDecimals(decimalPart) : minValue);
  }, [toTwoDecimals]);

  // Play beep sound for feedback
  const playBeep = useCallback((type: 'add' | 'remove' | 'error' | 'success') => {
    if (!soundEnabled) return;

    const frequencies: Record<string, number> = {
      add: 800,
      remove: 400,
      error: 200,
      success: 1000,
    };

    try {
      const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
      const oscillator = audioContext.createOscillator();
      const gainNode = audioContext.createGain();

      oscillator.connect(gainNode);
      gainNode.connect(audioContext.destination);

      oscillator.frequency.value = frequencies[type];
      oscillator.type = 'sine';
      gainNode.gain.value = 0.1;

      oscillator.start();
      oscillator.stop(audioContext.currentTime + 0.1);
    } catch (e) {
      // Audio not supported
    }
  }, [soundEnabled]);

  // ── STRICT parseScanInput: only matches barcode-like scan sequences ──
  // This function must NOT match natural product names containing 'x' or 'X'.
  // The code part before/after the separator must be alphanumeric only (no spaces, slashes)
  // to prevent false matches on names like "1/2X1/2 GI BOX".
  // Additionally, the code portion must be at least 3 characters long to prevent false
  // matches on input like "1X1" or "2X3" that are part of a product name being typed.
  const parseScanInput = (input: string): { code?: string; qty?: number } | null => {
    if (!input) return null;
    const trimmed = input.trim();
    if (!trimmed) return null;

    // Prefix pattern: <digits> <separator> <clean-code>
    // e.g. "2*BARCODE" or "3XCODE123"
    // Code part must be at least 3 chars to avoid matching product names like "1X1"
    const prefix = trimmed.match(/^\s*(\d+)\s*[\*xX\|\-]\s*([A-Za-z0-9_-]{3,})\s*$/);
    if (prefix) {
      const qty = Number(prefix[1]);
      const code = prefix[2].trim();
      if (code && qty > 0) return { qty, code };
    }

    // Suffix pattern: <clean-code> <separator> <digits>
    // e.g. "BARCODE*2" or "CODE-X-5"
    // Code part must be at least 3 chars to avoid product name collisions
    const suffix = trimmed.match(/^\s*([A-Za-z0-9_-]{3,})\s*[\*xX\|\-]\s*(\d+)\s*$/);
    if (suffix) {
      const code = suffix[1].trim();
      const qty = Number(suffix[2]);
      if (code && qty > 0) return { qty, code };
    }

    // Plain barcode (all digits or alphanumeric without spaces/slashes)
    // Must be at least 3 characters to avoid matching single characters typed in search
    const plain = trimmed.match(/^[A-Za-z0-9_]{3,}$/);
    if (plain) return { code: trimmed };

    return null;
  };

  /**
 * 🌟 Smart Price Formatter for Cart Columns:
 * ශත අගයක් ඇත්නම් පමණක් දශම 2ක් පෙන්වයි (.50), ශත නැතිනම් පූර්ණ සංඛ්‍යාව පමණක් පෙන්වයි (.00 ඉවත් කරයි).
 */
const formatCartPrice = (val: number | string | undefined | null): string => {
  if (val === undefined || val === null || val === '') return '0';
  const num = typeof val === 'string' ? parseFloat(val) : val;
  if (isNaN(num)) return '0';
  
  if (num % 1 !== 0) {
    return num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  return num.toLocaleString('en-US');
};

  // ── Search inventoryItems directly from live CatalogContext ──
  const filteredProducts = useMemo((): any[] => {
    if (!productSearch.trim()) return [];

    const raw = productSearch.trim();
    const normalizedQuery = raw.toLowerCase();

    // ── Priority 1: exact barcode match — single result ──
    // Only triggers if Barcode checkbox is active
    if (searchBarcode) {
      const barcodeHit = inventoryItems.find(
        item => item.barcode && item.barcode.trim() === raw
      );
      if (barcodeHit) {
        const sinhalaName = barcodeHit.nameSinhala || barcodeHit.nameSi || barcodeHit.name;
        return [{
          flatId: barcodeHit.id,
          product: { nameAlt: sinhalaName, sku: barcodeHit.searchKey, category: barcodeHit.productCategory } as any,
          variant: undefined,
          displayName: barcodeHit.name,
          displaySku: barcodeHit.searchKey,
          displayBarcode: barcodeHit.barcode,
          costPrice: barcodeHit.cost,
          wholesalePrice: barcodeHit.displayPrice,
          retailPrice: barcodeHit.salesPrice,
          discountedPrice: undefined,
          hasDiscount: false,
          stock: barcodeHit.storeQty,
          minStock: 0,
          isVariant: false,
          variantLabel: undefined,
        }];
      }
    }

    // ── Priority 2: exact product.no match — single result ──
    // Only triggers if Product No checkbox is active
    if (searchByNo) {
      const noHit = inventoryItems.find(
        item => item.no && String(item.no).trim() === raw
      );
      if (noHit) {
        const sinhalaName = noHit.nameSinhala || noHit.nameSi || noHit.name;
        return [{
          flatId: noHit.id,
          product: { nameAlt: sinhalaName, sku: noHit.searchKey, category: noHit.productCategory } as any,
          variant: undefined,
          displayName: noHit.name,
          displaySku: noHit.searchKey,
          displayBarcode: noHit.barcode || noHit.searchKey,
          costPrice: noHit.cost,
          wholesalePrice: noHit.displayPrice,
          retailPrice: noHit.salesPrice,
          discountedPrice: undefined,
          hasDiscount: false,
          stock: noHit.storeQty,
          minStock: 0,
          isVariant: false,
          variantLabel: undefined,
        }];
      }
    }

    // ── Priority 3: Relevance Weighted Scoring with Multi-Tier Natural Dimension Ordering ──
    const toFlat = (item: typeof inventoryItems[0]) => {
      const sinhalaName = item.nameSinhala || item.nameSi || item.name;
      return {
        flatId: item.id,
        product: { nameAlt: sinhalaName, sku: item.searchKey, category: item.productCategory } as any,
        variant: undefined,
        displayName: item.name,
        displaySku: item.searchKey,
        displayBarcode: item.barcode || item.searchKey,
        costPrice: item.cost,
        wholesalePrice: item.displayPrice,
        retailPrice: item.salesPrice,
        discountedPrice: undefined,
        hasDiscount: false,
        stock: item.storeQty,
        minStock: 0,
        isVariant: false,
        variantLabel: undefined,
      };
    };

    const hasAnyCheckbox = searchByName || searchByKey || searchBarcode || searchByNo;

    const ranked = rankSearchResults(
      inventoryItems,
      raw,
      (item) => {
        const candidate = {
          name: searchByName ? item.name : null,
          nameAlt: searchByName ? (item.nameSinhala || item.nameSi) : null,
          searchKey: searchByKey ? item.searchKey : null,
          barcode: searchBarcode ? item.barcode : null,
          size: (item as any).size || null,
          no: searchByNo ? item.no : null,
          price: item.salesPrice,
          category: item.productCategory,
        };

        return hasAnyCheckbox ? candidate : {
          name: item.name,
          nameAlt: item.nameSinhala || item.nameSi,
          searchKey: item.searchKey,
          barcode: item.barcode,
          size: (item as any).size || null,
          no: item.no,
          price: item.salesPrice,
          category: item.productCategory,
        };
      }
    );

    if (searchSortMode === 'dimension') {
      const sorted = [...ranked];
      sorted.sort((a, b) => {
        const cmp = naturalDimensionComparator(a, b, (item) => item.name);
        return searchSortOrder === 'asc' ? cmp : -cmp;
      });
      return sorted.map(toFlat);
    } else if (searchSortMode === 'price') {
      const sorted = [...ranked];
      sorted.sort((a, b) => {
        const priceA = Number(a.salesPrice || 0);
        const priceB = Number(b.salesPrice || 0);
        return searchSortOrder === 'asc' ? priceA - priceB : priceB - priceA;
      });
      return sorted.map(toFlat);
    } else if (searchSortMode === 'alphabetical') {
      const sorted = [...ranked];
      sorted.sort((a, b) => {
        const nameA = a.name || '';
        const nameB = b.name || '';
        const cmp = nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
        return searchSortOrder === 'asc' ? cmp : -cmp;
      });
      return sorted.map(toFlat);
    }

    return ranked.map(toFlat);
  }, [inventoryItems, productSearch, searchByKey, searchBarcode, searchByName, searchByNo, searchSortMode, searchSortOrder]);

  // ── Direct add to cart helper with qty 1 ──
  const addOneToCart = useCallback((flatProduct: FlattenedProduct) => {
    const masterProduct = inventoryItems.find(
      inv => inv.id === flatProduct.flatId
    );
    const ourPriceVal = Number(masterProduct?.salesPrice ?? flatProduct.retailPrice ?? 0);
    const displayPriceVal = Number(masterProduct?.displayPrice ?? flatProduct.wholesalePrice ?? 0);
    const costVal = Number(masterProduct?.cost ?? flatProduct.costPrice ?? 0);
    const lastPriceVal = Number(masterProduct?.lastPrice ?? 0);
    const storeQtyVal = Number(masterProduct?.storeQty ?? flatProduct.stock ?? 0);

    const existingItem = items.find((i) => i.productId === flatProduct.flatId);
    if (existingItem) {
      if (existingItem.quantity + 1 > storeQtyVal) {
        playBeep('error');
        toast.error(`${t('quickCheckout.insufficientStock')}: ${storeQtyVal} ${t('invoice.available')}`);
        return;
      }
      setItems(
        items.map((i) =>
          i.productId === flatProduct.flatId
            ? { ...i, quantity: i.quantity + 1, total: (i.quantity + 1) * ourPriceVal }
            : i
        )
      );
    } else {
      if (1 > storeQtyVal) {
        playBeep('error');
        toast.error(`${t('quickCheckout.insufficientStock')}: ${storeQtyVal} ${t('invoice.available')}`);
        return;
      }
      const newItem: QuickInvoiceItem = {
        id: `item-${Date.now()}`,
        productId: flatProduct.flatId,
        productName: flatProduct.displayName,
        productNameSi: flatProduct.product.nameAlt || flatProduct.displayName,
        variantId: flatProduct.variant?.id,
        size: flatProduct.variant?.size,
        quantity: 1,
        unitPrice: ourPriceVal,
        originalPrice: displayPriceVal,
        total: ourPriceVal,
        cost: costVal,
        lastPrice: lastPriceVal,
        salesPrice: ourPriceVal,
        displayPrice: displayPriceVal,
        ourPrice: ourPriceVal,
        storeQty: storeQtyVal,
      };
      setItems([...items, newItem]);
    }

    playBeep('add');
    setProductSearch('');
    setSelectedProductIndex(-1);
    searchInputRef.current?.focus();

    setTimeout(() => {
      if (cartItemsContainerRef.current) {
        cartItemsContainerRef.current.scrollTop = cartItemsContainerRef.current.scrollHeight;
      }
    }, 50);
  }, [items, inventoryItems, playBeep, t]);

  const addProductToCart = useCallback((flatProduct: FlattenedProduct, overrideQty?: number) => {
    const addQty = overrideQty && overrideQty > 0 ? overrideQty : 1;

    const masterProduct = inventoryItems.find(
      inv => inv.id === flatProduct.flatId
    );
    const ourPriceVal = Number(masterProduct?.salesPrice ?? flatProduct.retailPrice ?? 0);
    const displayPriceVal = Number(masterProduct?.displayPrice ?? flatProduct.wholesalePrice ?? 0);
    const costVal = Number(masterProduct?.cost ?? flatProduct.costPrice ?? 0);
    const lastPriceVal = Number(masterProduct?.lastPrice ?? 0);
    const storeQtyVal = Number(masterProduct?.storeQty ?? flatProduct.stock ?? 0);

    const existingItem = items.find((i) => i.productId === flatProduct.flatId);
    if (existingItem) {
      if (existingItem.quantity + addQty > storeQtyVal) {
        playBeep('error');
        toast.error(`${t('quickCheckout.insufficientStock')}: ${storeQtyVal} ${t('invoice.available')}`);
        return;
      }
      setItems(
        items.map((i) =>
          i.productId === flatProduct.flatId
            ? { ...i, quantity: i.quantity + addQty, total: (i.quantity + addQty) * ourPriceVal }
            : i
        )
      );
    } else {
      if (addQty > storeQtyVal) {
        playBeep('error');
        toast.error(`${t('quickCheckout.insufficientStock')}: ${storeQtyVal} ${t('invoice.available')}`);
        return;
      }
      const newItem: QuickInvoiceItem = {
        id: `item-${Date.now()}`,
        productId: flatProduct.flatId,
        productName: flatProduct.displayName,
        productNameSi: flatProduct.product.nameAlt || flatProduct.displayName,
        variantId: flatProduct.variant?.id,
        size: flatProduct.variant?.size,
        quantity: addQty,
        unitPrice: ourPriceVal,
        originalPrice: displayPriceVal,
        total: addQty * ourPriceVal,
        cost: costVal,
        lastPrice: lastPriceVal,
        salesPrice: ourPriceVal,
        displayPrice: displayPriceVal,
        ourPrice: ourPriceVal,
        storeQty: storeQtyVal,
      };
      setItems([...items, newItem]);
    }

    playBeep('add');
    setProductSearch('');
    setSelectedProductIndex(-1);
    searchInputRef.current?.focus();

    setTimeout(() => {
      if (cartItemsContainerRef.current) {
        cartItemsContainerRef.current.scrollTop = cartItemsContainerRef.current.scrollHeight;
      }
    }, 50);
  }, [items, inventoryItems, playBeep, t]);

  const findExactMatch = useCallback((input: string): FlattenedProduct | undefined => {
    const trimmed = input.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    return flattenedProducts.find(
      (fp) =>
        fp.displayBarcode === trimmed ||
        fp.displaySku.toLowerCase() === lower ||
        fp.product.sku.toLowerCase() === lower
    );
  }, [flattenedProducts]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const pasted = e.clipboardData.getData('text').trim();
    if (!pasted || pasted.length < 2) return;

    const match = findExactMatch(pasted);
    if (match && match.stock > 0) {
      e.preventDefault();
      addOneToCart(match);
      toast.success(`${match.displayName} ${t('quickCheckout.addedToCart')}`, { autoClose: 1500 });
      playBeep('add');
    }
  }, [findExactMatch, addOneToCart, playBeep, t]);

  const handleBarcodeScanDispatch = useCallback((scannedValue: string): boolean => {
    const trimmed = scannedValue.trim();
    if (!trimmed || trimmed.length < 4) return false;

    // First: try exact barcode match (if Barcode checkbox active)
    if (searchBarcode) {
      const foundProduct = inventoryItems.find(
        p => p.barcode && p.barcode.trim() === trimmed
      );
      if (foundProduct) {
        const sinhalaName = foundProduct.nameSinhala || foundProduct.nameSi || foundProduct.name;
        const fp: FlattenedProduct = {
          flatId: foundProduct.id,
          product: { nameAlt: sinhalaName, sku: foundProduct.searchKey, category: foundProduct.productCategory } as any,
          variant: undefined,
          displayName: foundProduct.name,
          displaySku: foundProduct.searchKey,
          displayBarcode: foundProduct.barcode,
          costPrice: foundProduct.cost,
          wholesalePrice: foundProduct.displayPrice,
          retailPrice: foundProduct.salesPrice,
          discountedPrice: undefined,
          hasDiscount: false,
          stock: foundProduct.storeQty,
          minStock: 0,
          isVariant: false,
          variantLabel: undefined,
        } as FlattenedProduct;

        addOneToCart(fp);
        toast.success(`${foundProduct.name} ${t('quickCheckout.addedToCart')}`, { autoClose: 2000 });
        setProductSearch('');
        setSelectedProductIndex(-1);
        searchInputRef.current?.focus();
        return true;
      }
    }

    // Second: try exact product.no match (if Product No checkbox active)
    if (searchByNo) {
      const foundByNo = inventoryItems.find(
        p => p.no && String(p.no).trim() === trimmed
      );
      if (foundByNo) {
        const sinhalaName = foundByNo.nameSinhala || foundByNo.nameSi || foundByNo.name;
        const fp: FlattenedProduct = {
          flatId: foundByNo.id,
          product: { nameAlt: sinhalaName, sku: foundByNo.searchKey, category: foundByNo.productCategory } as any,
          variant: undefined,
          displayName: foundByNo.name,
          displaySku: foundByNo.searchKey,
          displayBarcode: foundByNo.barcode || foundByNo.searchKey,
          costPrice: foundByNo.cost,
          wholesalePrice: foundByNo.displayPrice,
          retailPrice: foundByNo.salesPrice,
          discountedPrice: undefined,
          hasDiscount: false,
          stock: foundByNo.storeQty,
          minStock: 0,
          isVariant: false,
          variantLabel: undefined,
        } as FlattenedProduct;

        addOneToCart(fp);
        toast.success(`${foundByNo.name} ${t('quickCheckout.addedToCart')}`, { autoClose: 2000 });
        setProductSearch('');
        setSelectedProductIndex(-1);
        searchInputRef.current?.focus();
        return true;
      }
    }

    return false;
  }, [inventoryItems, addOneToCart, t, searchBarcode, searchByNo]);

  // Auto-detect barcode scan / direct paste (when field gains input) — direct add to cart
  useEffect(() => {
    if (filteredProducts.length === 1 && productSearch.length >= 2) {
      const flatProduct = filteredProducts[0];
      const raw = productSearch.trim();
      const lower = raw.toLowerCase();
      const isExactMatch =
        flatProduct.displayBarcode === raw ||
        flatProduct.displaySku.toLowerCase() === lower ||
        flatProduct.product.sku.toLowerCase() === lower ||
        // Also check product.no from the master inventory item
        (searchByNo && inventoryItems.some(inv =>
          inv.id === flatProduct.flatId && inv.no && String(inv.no).trim() === raw
        ));

      if (isExactMatch) {
        if (flatProduct.stock > 0) {
          addOneToCart(flatProduct);
          setProductSearch('');
          setSelectedProductIndex(-1);
          playBeep('add');
          toast.success(`${flatProduct.displayName} ${t('quickCheckout.addedToCart')}`, { autoClose: 1500 });
        } else {
          playBeep('error');
          toast.error(t('quickCheckout.insufficientStock'));
        }
      }
    }
  }, [filteredProducts, productSearch, addOneToCart, playBeep, t]);

  const parseQuantityInput = useCallback((input: string): number => {
    const trimmed = input.trim();
    if (!trimmed.length) return NaN;
    if (trimmed.startsWith('.')) {
      return parseFloat('0' + trimmed);
    }
    const fractionMatch = trimmed.match(/^(\d+)\s*\/\s*(\d+)$/);
    if (fractionMatch) {
      const num = parseInt(fractionMatch[1], 10);
      const den = parseInt(fractionMatch[2], 10);
      if (den > 0) return num / den;
    }
    const mixedMatch = trimmed.match(/^(\d+)\s+(\d+)\s*\/\s*(\d+)$/);
    if (mixedMatch) {
      const whole = parseInt(mixedMatch[1], 10);
      const num = parseInt(mixedMatch[2], 10);
      const den = parseInt(mixedMatch[3], 10);
      if (den > 0) return whole + num / den;
    }
    return parseFloat(trimmed);
  }, []);

  const removeItem = useCallback((itemId: string) => {
    setItems(items.filter((i) => i.id !== itemId));
    playBeep('remove');
  }, [items, playBeep]);

  const applyDiscountToAll = useCallback((percent: number) => {
    if (items.length === 0) {
      toast.error(t('invoice.noItemsYet'));
      return;
    }
    if (percent <= 0 || percent > 100) {
      toast.error(t('invoice.enterDiscountPercent'));
      return;
    }

    setItems(items.map(item => {
      const discountedPrice = Math.round(item.originalPrice * (1 - percent / 100));
      return {
        ...item,
        unitPrice: discountedPrice,
        total: item.quantity * discountedPrice,
      };
    }));

    toast.success(`${percent}% ${t('invoice.discountApplied')}`);
    setBulkDiscountPercent(0);
    playBeep('add');
  }, [items, t, playBeep]);

  // Lightweight direct state setter — NO validation, NO toast
  const setCartItemPrice = useCallback((itemId: string, newPrice: number) => {
    const sanitizedPrice = Number(newPrice || 0);
    setItems((prevItems) =>
      prevItems.map((item) =>
        item.id === itemId
          ? {
            ...item,
            salesPrice: sanitizedPrice,
            ourPrice: sanitizedPrice,
            unitPrice: sanitizedPrice,
            total: sanitizedPrice * item.quantity,
          }
          : item
      )
    );
  }, []);

  // Silent live state update — NO validation during keystroke typing
  const handleUpdateCartItemPrice = useCallback((itemId: string, newPrice: number) => {
    setCartItemPrice(itemId, newPrice);
  }, [setCartItemPrice]);

  // Commit-time deferred price validation + auto-correction — fires ONLY on Enter or Blur
  const commitCartItemPrice = useCallback((itemId: string) => {
    const targetItem = items.find(i => i.id === itemId);
    if (!targetItem) {
      setEditingCell(null);
      return;
    }

    const lastPriceThreshold = Number(targetItem.lastPrice ?? 0);
    const sanitizedPrice = parseFloat(inlineEditStr);

    if (isNaN(sanitizedPrice) || sanitizedPrice < 0) {
      // Invalid input — reset to last valid price
      const resetPrice = Number(targetItem.salesPrice || targetItem.ourPrice || 0);
      setInlineEditStr(String(resetPrice));
      setEditingCell(null);
      return;
    }

    // Apply the typed value silently first (it may have been partially typed)
    setCartItemPrice(itemId, sanitizedPrice);

    if (lastPriceThreshold > 0 && sanitizedPrice < lastPriceThreshold) {
      // Auto-correct: reset to lastPrice threshold
      playBeep('error');
      toast.error(
        `Price cannot drop below the last-price threshold: Rs. ${lastPriceThreshold.toFixed(2)}. Auto-corrected to threshold.`,
        { autoClose: 4000 }
      );
      setCartItemPrice(itemId, lastPriceThreshold);
      setInlineEditStr(String(lastPriceThreshold));
    }

    setEditingCell(null);
  }, [items, inlineEditStr, playBeep, toast, setCartItemPrice]);

  const updateItemQuantity = useCallback((itemId: string, newQuantity: number) => {
    const roundedQty = toTwoDecimals(newQuantity);
    if (roundedQty <= 0) {
      removeItem(itemId);
      return;
    }

    const item = items.find((i) => i.id === itemId);
    if (item) {
      const flatProduct = flattenedProducts.find((fp) => fp.flatId === item.productId);
      if (flatProduct && roundedQty > flatProduct.stock) {
        playBeep('error');
        toast.error(`${t('quickCheckout.insufficientStock')}: ${flatProduct.stock} ${t('invoice.available')}`);
        return;
      }
    }

    setItems(items.map(i =>
      i.id === itemId
        ? { ...i, quantity: roundedQty, total: roundedQty * Number(i.salesPrice || i.ourPrice || i.unitPrice) }
        : i
    ));
  }, [items, flattenedProducts, removeItem, playBeep, t, toTwoDecimals]);

  const handleTouchStart = useCallback((e: React.TouchEvent, itemId: string) => {
    setTouchStartX(e.touches[0].clientX);
    setSwipedItemId(itemId);
  }, []);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (!swipedItemId) return;
    const delta = e.touches[0].clientX - touchStartX;
    setTouchDeltaX(Math.max(-100, Math.min(100, delta)));
  }, [swipedItemId, touchStartX]);

  const handleTouchEnd = useCallback(() => {
    if (Math.abs(touchDeltaX) > 60) {
      const item = items.find(i => i.id === swipedItemId);
      if (item) {
        if (touchDeltaX < -60) {
          removeItem(item.id);
          toast.success(t('quickCheckout.itemRemoved'));
        } else if (touchDeltaX > 60) {
          updateItemQuantity(item.id, item.quantity + 1);
        }
      }
    }
    setTouchDeltaX(0);
    setSwipedItemId(null);
  }, [touchDeltaX, swipedItemId, items, removeItem, updateItemQuantity, t]);

  const quickAddProduct = useCallback((flatProduct: FlattenedProduct) => {
    addProductToCart(flatProduct, 1);
    if (isMobile) {
      toast.success(`${flatProduct.displayName} ${t('quickCheckout.addedToCart')}`, { autoClose: 1500 });
    }
  }, [addProductToCart, isMobile, t]);

  const [quickAddPriceStr, setQuickAddPriceStr] = useState<string>('');
  const [quickAddDisplayPriceStr, setQuickAddDisplayPriceStr] = useState<string>('');
  const [quickAddQtyStr, setQuickAddQtyStr] = useState<string>('1');

  const addQuickAddItem = useCallback(() => {
    const rawQty = parseQuantityInput(quickAddQtyStr);
    const qtyParsed = toTwoDecimals(rawQty);
    const salesPriceParsed = parseQuantityInput(quickAddPriceStr);
    const displayPriceParsed = quickAddDisplayPriceStr.trim()
      ? parseQuantityInput(quickAddDisplayPriceStr)
      : salesPriceParsed;

    if (!quickAddName.trim() || isNaN(salesPriceParsed) || salesPriceParsed <= 0 || isNaN(qtyParsed) || qtyParsed <= 0 || isNaN(displayPriceParsed) || displayPriceParsed <= 0) {
      playBeep('error');
      toast.error(t('quickCheckout.quickAddValidation'));
      return;
    }

    const newItem: QuickInvoiceItem = {
      id: `custom-${Date.now()}`,
      productId: `custom-${Date.now()}`,
      productName: quickAddName.trim(),
      quantity: qtyParsed,
      unitPrice: salesPriceParsed,
      originalPrice: displayPriceParsed,
      salesPrice: salesPriceParsed,
      ourPrice: salesPriceParsed,
      displayPrice: displayPriceParsed,
      total: qtyParsed * salesPriceParsed,
    };

    setItems(prev => [...prev, newItem]);
    playBeep('add');
    toast.success(`${quickAddName} × ${qtyParsed} ${t('quickCheckout.addedToCart')}`);

    setQuickAddName('');
    setQuickAddPrice(0);
    setQuickAddDisplayPrice(0);
    setQuickAddQty(1);
    setQuickAddPriceStr('');
    setQuickAddDisplayPriceStr('');
    setQuickAddQtyStr('1');
    setIsQuickAddMode(false);
    setQuickAddFocusField('name');
    searchInputRef.current?.focus();

    setTimeout(() => {
      if (cartItemsContainerRef.current) {
        cartItemsContainerRef.current.scrollTop = cartItemsContainerRef.current.scrollHeight;
      }
    }, 50);
  }, [quickAddName, quickAddPriceStr, quickAddDisplayPriceStr, quickAddQtyStr, parseQuantityInput, toTwoDecimals, playBeep, t]);

  const computedSubtotal = useMemo(() => {
    return items.reduce((acc, item) => acc + (Number(item.salesPrice || item.ourPrice || 0) * item.quantity), 0);
  }, [items]);

  const computedDiscount = Number(discount) || 0;
  const computedFinalTotal = Math.max(0, computedSubtotal - computedDiscount);

  const computedCustomerProfit = useMemo(() => {
    const priceGapSavings = items.reduce((acc, item) => {
      const display = Number(item.displayPrice || 0);
      const sales = Number(item.salesPrice || item.ourPrice || 0);
      return acc + ((display - sales) * item.quantity);
    }, 0);
    return priceGapSavings + (Number(discount) || 0);
  }, [items, discount]);

  const subtotal = items.reduce((sum, item) => sum + (Number(item.salesPrice || item.ourPrice || 0) * item.quantity), 0);

  const [receivedAmount, setReceivedAmount] = useState<number>(0);
  const receivedAmountInputRef = useRef<HTMLInputElement>(null);
  const isReceivedAmountManuallyEdited = useRef<boolean>(false);
  const isExplicitCreditMode = useRef<boolean>(false);

  /**
   * Explicit Credit selection handler:
   * 1. Clears receivedAmount (set to 0).
   * 2. Forces paymentMethod = 'credit'.
   * 3. Sets isExplicitCreditMode.current = true.  
   * 4. Due balance immediately reflects the full invoice total.
   */
  const handleSelectCredit = useCallback(() => {
    setPaymentMethod('credit');
    setReceivedAmount(0);
    isExplicitCreditMode.current = true;
    isReceivedAmountManuallyEdited.current = true;
    playBeep('add');
  }, [playBeep]);

  /**
   * Explicit Cash selection handler:
   * 1. Auto-fills receivedAmount = computedFinalTotal.
   * 2. Sets paymentMethod = 'cash'.
   * 3. Resets isExplicitCreditMode.current = false.
   * 4. Due balance becomes 0.
   */
  const handleSelectCash = useCallback(() => {
    setPaymentMethod('cash');
    setReceivedAmount(computedFinalTotal);
    isExplicitCreditMode.current = false;
    isReceivedAmountManuallyEdited.current = false;
    playBeep('add');
  }, [computedFinalTotal, playBeep]);

  /**
   * Reactive input change handler for receivedAmount:
   * 1. If val < totalAmount:
   *    - Keep / switch paymentMethod to 'credit'.
   *    - Compute dueAmount = Math.max(0, totalAmount - val).
   * 2. If val >= totalAmount:
   *    - Automatically toggle paymentMethod to 'cash'.
   *    - Clear isExplicitCreditMode.
   * 3. If operator explicitly clicked 'Credit' and enters a partial amount,
   *    ensures mode strictly remains 'credit' without jumping back to Cash.
   */
  const handleReceivedAmountChange = useCallback((value: string) => {
    isReceivedAmountManuallyEdited.current = true;
    const numVal = parseFloat(value);
    const sanitizedVal = isNaN(numVal) || numVal < 0 ? 0 : numVal;
    setReceivedAmount(sanitizedVal);

    if (sanitizedVal < computedFinalTotal) {
      setPaymentMethod('credit');
    } else {
      setPaymentMethod('cash');
      isExplicitCreditMode.current = false;
    }
  }, [computedFinalTotal]);

  // ── POS Cash Auto-synchronization for unedited cash bills ──
  useEffect(() => {
    if (paymentMethod === 'cash' && !isReceivedAmountManuallyEdited.current) {
      setReceivedAmount(computedFinalTotal);
    }
  }, [computedFinalTotal, paymentMethod]);

  // Explicitly parse tender: 0 or empty string strictly equals 0 tender (not full payment)
  const tender = (receivedAmount === null || receivedAmount === undefined || isNaN(Number(receivedAmount))) ? 0 : Number(receivedAmount);
  // Computed due balance:
  const dueAmount = paymentMethod === 'credit'
    ? Math.max(0, computedFinalTotal - tender)
    : (tender < computedFinalTotal ? Math.max(0, computedFinalTotal - tender) : 0);
  // Signed balance: positive = change (surplus), negative = deficit (amount still due)
  const changeAmount = paymentMethod === 'cash' && tender > computedFinalTotal
    ? Number((tender - computedFinalTotal).toFixed(2))
    : 0;
  const isDeficit = tender > 0 && tender < computedFinalTotal;
  const walkInDueBalance = isCurrentCustomerWalkIn ? dueAmount : 0;
  const hasWalkInCreditRisk = isCurrentCustomerWalkIn && dueAmount > 0 && items.length > 0;

  // ═══════════════════════════════════════════════════════════════════════
  // LIVE SYNC — real-time bidirectional cart mirroring between terminals
  // ═══════════════════════════════════════════════════════════════════════
  // tenantId: falls back to a fixed default because this codebase does not
  // currently expose multi-tenant IDs on the auth user object — swap for
  // `currentUser?.tenantId` once that field exists on the backend/user model.
  const tenantId = (currentUser as any)?.tenantId || 'default-tenant';
  const userRole = (currentUser as any)?.role || 'cashier';

  const handleRemoteCartState = useCallback((payload: CartStatePayload) => {
    // Mirror every synced field. Because these are plain setState calls
    // (not remounts), the currently-focused input on THIS terminal keeps
    // its DOM identity and focus — only the values change underneath it.
    setItems(payload.items as QuickInvoiceItem[]);
    setDiscount(payload.discount);
    setReceivedAmount(payload.receivedAmount);
    setSelectedCustomerId(payload.selectedCustomerId);
    setPaymentMethod(payload.paymentMethod);
  }, []);

  const handleRemoteInvoiceFinalized = useCallback((payload: InvoiceSavedPayload) => {
    toast.success(
      `${t('quickCheckout.saleCompleted')}: ${payload.invoiceNumber} ${payload.finalizedBy ? `(${payload.finalizedBy})` : ''}`,
    );
    setItems([]);
    setDiscount(0);
    setReceivedAmount(0);
    setSelectedProductIndex(-1);
  }, [t]);

  const liveSync = useCheckoutLiveSync({
    enabled: liveSyncEnabled && !!sessionCode,
    tenantId,
    terminalId: sessionCode,
    userRole,
    onRemoteCartState: handleRemoteCartState,
    onInvoiceFinalized: handleRemoteInvoiceFinalized,
  });

  // ── State Broadcast (Sender) ──
  // Fires whenever items/discount/customer/receivedAmount/paymentMethod
  // change locally. The hook itself debounces + guards against re-broadcast
  // loops (see useCheckoutLiveSync's isApplyingRemoteState lock).
  useEffect(() => {
    if (!liveSyncEnabled || !sessionCode || !liveSync.isConnected) return;

    if (items.length === 0 && liveSync.peerCount > 1 && !liveSync.isApplyingRemoteState()) {
      return;
    }

    liveSync.broadcastCartState({
      items,
      discount,
      selectedCustomerId,
      receivedAmount,
      paymentMethod,
    });
  }, [items, discount, selectedCustomerId, receivedAmount, paymentMethod, liveSyncEnabled, sessionCode, liveSync.isConnected]);

  const generateSessionCode = useCallback(() => {
    const code = Math.random().toString(36).slice(2, 8).toUpperCase();
    setSessionCode(code);
    try { localStorage.setItem('pos_terminal_session_code', code); } catch { /* ignore */ }
    setLiveSyncEnabled(true);
  }, []);

  const joinSessionCode = useCallback((code: string) => {
    const clean = code.trim().toUpperCase();
    setSessionCode(clean);
    try { localStorage.setItem('pos_terminal_session_code', clean); } catch { /* ignore */ }
    if (clean) setLiveSyncEnabled(true);
  }, []);

  const clearCart = useCallback(() => {
    isReceivedAmountManuallyEdited.current = false;
    setItems([]);
    setProductSearch('');
    setDiscount(0);
    setReceivedAmount(0);
    setSelectedProductIndex(-1);
    searchInputRef.current?.focus();
  }, []);

  const finalizeSale = useCallback((invoiceNumber?: string, finalizedTotal?: number) => {
    invalidateNextInvoiceNumberCache();
    loadNextInvoiceNumber().then((next) => {
      if (next) setDbNextInvoiceNumber(next);
    }).catch(() => { });

    // ── Universal Checkout: tell every other live-synced terminal that the
    //    sale is done so their carts clear in lockstep with this one. ──
    if (liveSyncEnabled && sessionCode && invoiceNumber) {
      liveSync.broadcastInvoiceSaved({
        invoiceNumber,
        total: finalizedTotal ?? computedFinalTotal,
        finalizedBy: currentUser?.name || 'Admin User',
      });
    }

    isReceivedAmountManuallyEdited.current = false;
    setItems([]);
    setDiscount(0);
    setReceivedAmount(0);
    setIsProcessing(false);
    searchInputRef.current?.focus();
    if (invoiceNumber) {
      toast.success(`${t('quickCheckout.saleCompleted')}: ${invoiceNumber}`);
    } else {
      toast.success(t('quickCheckout.saleCompleted'));
    }
  }, [t, liveSyncEnabled, sessionCode, liveSync, computedFinalTotal, currentUser]);

  const handleCheckout = useCallback(async () => {
    if (items.length === 0 || isProcessing) return;

    // Check if we are handling a replacement modification instead of an entirely fresh sale
    if (editInvoiceId) {
      // BEYOND CRITICAL: In Edit Mode, Route the Checkout & Print F12 trigger into the PUT update service pipeline!
      setIsProcessing(true);
      try {
        const resolved = await api.get<any>(`/invoices/${editInvoiceId}`);
        const resolvedInvoice = resolved?.data ?? resolved;
        const dbUuid = resolvedInvoice?.id || editInvoiceId;

        const invoiceDiscount = Math.round(computedDiscount * 100) / 100;

        // Dispatch exact aligned payload structure via PUT to update instead of duplicating rows
        // ⚠️ CRITICAL: Use absolute array index position for item matching, NOT productId-based
        // lookups. This eliminates ALL hash collisions when multiple custom/temporary items
        // share productId: null. The backend update() now uses the same index-based protocol.
        const invoiceItems = items.map((item, index) => {
          // Index-based lookup: use the DB item at the same array index position
          const dbItemAtIndex = resolvedInvoice?.items?.[index];
          return {
            id: dbItemAtIndex?.id || item.id,
            productId: sanitizeProductId(item.productId),
            productName: item.productName,
            productNameSi: item.productNameSi,
            quantity: item.quantity,
            unitPrice: Number(item.salesPrice || item.ourPrice || item.unitPrice),
            originalPrice: Number(item.displayPrice || item.originalPrice || item.unitPrice),
            total: Number(item.salesPrice || item.ourPrice || item.unitPrice) * item.quantity,
          };
        });

        const editTender = (receivedAmount === null || (receivedAmount as any) === undefined || isNaN(Number(receivedAmount))) ? 0 : Number(receivedAmount);
        const editDueBalance = paymentMethod === 'credit'
          ? (editTender === 0 ? computedFinalTotal : Math.max(0, computedFinalTotal - editTender))
          : Math.max(0, computedFinalTotal - editTender);
        const editStatus = paymentMethod === 'credit'
          ? (editDueBalance > 0 ? 'pending' : 'paid')
          : (editDueBalance > 0 ? 'pending' : 'paid');

        const payloadData = {
          customerId: selectedCustomerId || 'walk-in',
          discount: invoiceDiscount,
          subtotal: Math.round(computedSubtotal * 100) / 100,
          total: Math.round(computedFinalTotal * 100) / 100,
          receivedAmount: Math.round(editTender * 100) / 100,
          changeAmount: changeAmount !== 0 ? Math.round(changeAmount * 100) / 100 : 0,
          paymentMethod: paymentMethod,
          status: editStatus,
          items: invoiceItems,
        };

        // Send PUT using the resolved internal UUID
        await api.put(`/invoices/${dbUuid}`, payloadData);

        playBeep('success');

        const dbWalkIn = customers.find(c => isWalkInCustomer(c));
        const selectedCust = selectedCustomerId && !isWalkInCustomer({ id: selectedCustomerId })
          ? findCustomerById(selectedCustomerId)
          : dbWalkIn;
        const resolvedPrintCust = (selectedCust && !isWalkInCustomer(selectedCust))
          ? {
              ...selectedCust,
              loanBalance: previousDueBalance,
              dueBalance: previousDueBalance,
            }
          : (dbWalkIn || {
              id: 'default-customer',
              name: isSinhala ? 'සාමාන්‍ය පාරිභෝගිකයා' : 'Walk-in Customer',
              email: '',
              phone: '0000000000',
              address: '',
              customerType: 'regular',
              loanBalance: 0,
            });

        try {
          const savedInvoiceNumber = resolvedInvoice?.invoiceNumber || 'N/A';
          await printInvoice(
            {
              ...payloadData,
              id: dbUuid,
              invoiceNumber: savedInvoiceNumber,
              items: items as any,
              tax: 0,
            } as Invoice,
            resolvedPrintCust,
            isSinhala ? 'si' : 'en',
            currentUser?.name || 'Admin User',
          );
        } catch {
          toast.error(t('quickCheckout.printBlocked'));
        }

        toast.success(t('quickCheckout.invoiceUpdated'));
        clearCart();
        navigate('/invoices');
      } catch (err: any) {
        toast.error(err?.response?.data?.message || err?.message || 'Failed to update invoice');
        playBeep('error');
      } finally {
        setIsProcessing(false);
      }
      return; // Terminate execution thread here safely
    }

    setIsProcessing(true);

    const invoiceNumber = dbNextInvoiceNumber;
    const invoiceDiscount = Math.round(computedDiscount * 100) / 100;
    const invoiceItems = items.map(item => ({
      productId: sanitizeProductId(item.productId),
      productName: item.productName,
      productNameSi: item.productNameSi,
      quantity: item.quantity,
      unitPrice: Number(item.salesPrice || item.ourPrice || item.unitPrice),
      originalPrice: Number(item.displayPrice || item.originalPrice || item.unitPrice),
      discount: item.discount ?? 0,
      total: Number(item.salesPrice || item.ourPrice || item.unitPrice) * item.quantity,
    }));

    const dbWalkIn = customers.find(c => isWalkInCustomer(c));
    const selectedCust = selectedCustomerId && !isWalkInCustomer({ id: selectedCustomerId })
      ? findCustomerById(selectedCustomerId)
      : dbWalkIn;
    const resolvedCustomerId = selectedCust?.id || (isCurrentCustomerWalkIn ? (dbWalkIn?.id || 'default-customer') : selectedCustomerId);
    const customerName = selectedCust?.name || (isSinhala ? 'සාමාන්‍ය පාරිභෝගිකයා' : 'Walk-in Customer');

    // Explicit tender calculation:
    const parsedTender = (receivedAmount === null || (receivedAmount as any) === undefined || isNaN(Number(receivedAmount))) ? 0 : Number(receivedAmount);
    // POS Cash Protection: If walk-in and cash payment with no receivedAmount entered, auto-fill total
    const effectiveReceivedAmount = isCurrentCustomerWalkIn && paymentMethod === 'cash' && (parsedTender <= 0)
      ? computedFinalTotal
      : parsedTender;
    const effectiveTender = (effectiveReceivedAmount === null || (effectiveReceivedAmount as any) === undefined || isNaN(Number(effectiveReceivedAmount))) ? 0 : Number(effectiveReceivedAmount);
    const effectiveDueBalance = paymentMethod === 'credit'
      ? (effectiveTender === 0 ? computedFinalTotal : Math.max(0, computedFinalTotal - effectiveTender))
      : Math.max(0, computedFinalTotal - effectiveTender);
    const effectiveStatus = paymentMethod === 'credit'
      ? (effectiveDueBalance > 0 ? 'pending' : 'paid')
      : (effectiveDueBalance > 0 ? 'pending' : 'paid');
    const effectiveChangeAmount = effectiveTender > 0
      ? Number((effectiveTender - computedFinalTotal).toFixed(2))
      : 0;

    // Build payload matching backend InvoiceService.create input schema
    const payload = {
      customerId: resolvedCustomerId || '',
      customerName,
      subtotal: Math.round(computedSubtotal * 100) / 100,
      discount: invoiceDiscount,
      total: Math.round(computedFinalTotal * 100) / 100,
      receivedAmount: Math.round(effectiveTender * 100) / 100,
      changeAmount: effectiveChangeAmount !== 0 ? Math.round(effectiveChangeAmount * 100) / 100 : 0,
      issueDate: new Date().toISOString(),
      dueDate: new Date().toISOString(),
      paymentMethod,
      status: effectiveStatus,
      items: invoiceItems,
    };

    try {
      // 1. POST to backend — this is the actual database write
      const response: any = await api.post('/invoices', payload);
      const savedInvoice = response?.data ?? response;
      const savedInvoiceNumber = savedInvoice?.invoiceNumber || invoiceNumber;

      applyInstantStockSync(items);
      playBeep('success');

      // 2. Print receipt with resolved database customer (passing true context-aware previous due)
      const resolvedPrintCust: Customer = (selectedCust && !isWalkInCustomer(selectedCust))
        ? {
            ...selectedCust,
            loanBalance: previousDueBalance,
            dueBalance: previousDueBalance,
          }
        : (dbWalkIn || {
            id: 'default-customer',
            name: isSinhala ? 'සාමාන්‍ය පාරිභෝගිකයා' : 'Walk-in Customer',
            email: '',
            phone: '0000000000',
            address: '',
            customerType: 'regular',
            loanBalance: 0,
          });

      try {
        await printInvoice(
          {
            ...payload,
            id: savedInvoice?.id || `inv-${Date.now()}`,
            invoiceNumber: savedInvoiceNumber,
            items: items as any,
            tax: 0,
          } as Invoice,
          resolvedPrintCust,
          isSinhala ? 'si' : 'en',
          currentUser?.name || 'Admin User',
        );
      } catch {
        toast.error(t('quickCheckout.printBlocked'));
      }

      // 3. Clear UI state and show success ONLY after HTTP 201/200 confirmed
      finalizeSale(savedInvoiceNumber, computedFinalTotal);

      // 4. If in edit mode, redirect to invoices list
      if (editInvoiceId) {
        navigate('/invoices');
      }
    } catch (err: any) {
      setIsProcessing(false);
      toast.error(err?.response?.data?.message || err?.message || 'Failed to save invoice');
      playBeep('error');
    }
  }, [items, computedSubtotal, computedFinalTotal, computedDiscount, selectedCustomerId, paymentMethod, playBeep, t, finalizeSale, receivedAmount, changeAmount, isSinhala, findCustomerById, editInvoiceId, navigate, applyInstantStockSync, dbNextInvoiceNumber]);

  // ── Update existing invoice via PUT /api/invoices/:id ──
  const handleUpdateInvoice = useCallback(async () => {
    if (items.length === 0 || isProcessing || !editInvoiceId) return;

    setIsProcessing(true);

    try {
      // 1. Resolve the actual internal UUID from the backend by fetching
      //    the invoice first. The backend's getById handles both UUID and
      //    invoiceNumber lookup, returning the full record with the DB id.
      const resolved = await api.get<any>(`/invoices/${editInvoiceId}`);
      const resolvedInvoice = resolved?.data ?? resolved;
      const dbUuid = resolvedInvoice?.id || editInvoiceId;

      const invoiceDiscount = Math.round(computedDiscount * 100) / 100;

      // Hydrate item payload with database UUIDs from the resolved invoice.
      // ⚠️ CRITICAL: Use absolute array index position for item matching, NOT
      // productId-based lookups. This eliminates ALL hash collisions when multiple
      // custom/temporary items share productId: null. The backend update() now
      // uses the same index-based protocol for final alignment.
      const invoiceItems = items.map((item, index) => {
        // Index-based lookup: use the DB item at the same array index position
        const dbItemAtIndex = resolvedInvoice?.items?.[index];
        return {
          id: dbItemAtIndex?.id || item.id,
          productId: sanitizeProductId(item.productId),
          productName: item.productName,
          productNameSi: item.productNameSi,
          quantity: item.quantity,
          unitPrice: Number(item.salesPrice || item.ourPrice || item.unitPrice),
          originalPrice: Number(item.displayPrice || item.originalPrice || item.unitPrice),
          total: Number(item.salesPrice || item.ourPrice || item.unitPrice) * item.quantity,
        };
      });

      const updateTender = (receivedAmount === null || (receivedAmount as any) === undefined || isNaN(Number(receivedAmount))) ? 0 : Number(receivedAmount);
      const updateDueBalance = paymentMethod === 'credit'
        ? (updateTender === 0 ? computedFinalTotal : Math.max(0, computedFinalTotal - updateTender))
        : Math.max(0, computedFinalTotal - updateTender);
      const updateStatus = paymentMethod === 'credit'
        ? (updateDueBalance > 0 ? 'pending' : 'paid')
        : (updateDueBalance > 0 ? 'pending' : 'paid');

      const payloadData = {
        customerId: selectedCustomerId || 'walk-in',
        discount: invoiceDiscount,
        subtotal: Math.round(computedSubtotal * 100) / 100,
        total: Math.round(computedFinalTotal * 100) / 100,
        receivedAmount: Math.round(updateTender * 100) / 100,
        changeAmount: changeAmount !== 0 ? Math.round(changeAmount * 100) / 100 : 0,
        paymentMethod: paymentMethod,
        status: updateStatus,
        items: invoiceItems,
      };

      // 2. Send PUT using the resolved internal UUID to ensure the backend
      //    routes to the correct database record
      await api.put(`/invoices/${dbUuid}`, payloadData);

      playBeep('success');
      toast.success(t('quickCheckout.invoiceUpdated'));

      await refreshCategories();

      setItems([]);
      setDiscount(0);
      setReceivedAmount(0);

      navigate('/invoices');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to update invoice');
    } finally {
      setIsProcessing(false);
    }
  }, [items, computedSubtotal, computedFinalTotal, computedDiscount, selectedCustomerId, paymentMethod, editInvoiceId, receivedAmount, changeAmount, playBeep, t, navigate, refreshCategories]);

  const handleQuickSave = useCallback(async () => {
    if (items.length === 0 || isProcessing) return;

    setIsProcessing(true);

    const invoiceNumber = dbNextInvoiceNumber;
    const invoiceDiscount = Math.round(computedDiscount * 100) / 100;
    const invoiceItems = items.map(item => ({
      productId: sanitizeProductId(item.productId),
      productName: item.productName,
      productNameSi: item.productNameSi,
      quantity: item.quantity,
      unitPrice: Number(item.salesPrice || item.ourPrice || item.unitPrice),
      originalPrice: Number(item.displayPrice || item.originalPrice || item.unitPrice),
      discount: item.discount ?? 0,
      total: Number(item.salesPrice || item.ourPrice || item.unitPrice) * item.quantity,
    }));

    const dbWalkIn = customers.find(c => isWalkInCustomer(c));
    const selectedCust = selectedCustomerId && !isWalkInCustomer({ id: selectedCustomerId })
      ? findCustomerById(selectedCustomerId)
      : dbWalkIn;
    const resolvedCustomerId = selectedCust?.id || (isCurrentCustomerWalkIn ? (dbWalkIn?.id || 'default-customer') : selectedCustomerId);
    const customerName = selectedCust?.name || (isSinhala ? 'සාමාන්‍ය පාරිභෝගිකයා' : 'Walk-in Customer');

    // Explicit tender calculation:
    const parsedTender = (receivedAmount === null || (receivedAmount as any) === undefined || isNaN(Number(receivedAmount))) ? 0 : Number(receivedAmount);
    // POS Cash Protection: If walk-in and cash payment with no receivedAmount entered, auto-fill total
    const effectiveReceivedAmount = isCurrentCustomerWalkIn && paymentMethod === 'cash' && (parsedTender <= 0)
      ? computedFinalTotal
      : parsedTender;
    const effectiveTender = (effectiveReceivedAmount === null || (effectiveReceivedAmount as any) === undefined || isNaN(Number(effectiveReceivedAmount))) ? 0 : Number(effectiveReceivedAmount);
    const effectiveDueBalance = paymentMethod === 'credit'
      ? (effectiveTender === 0 ? computedFinalTotal : Math.max(0, computedFinalTotal - effectiveTender))
      : Math.max(0, computedFinalTotal - effectiveTender);
    const effectiveStatus = paymentMethod === 'credit'
      ? (effectiveDueBalance > 0 ? 'pending' : 'paid')
      : (effectiveDueBalance > 0 ? 'pending' : 'paid');
    const effectiveChangeAmount = effectiveTender > 0
      ? Number((effectiveTender - computedFinalTotal).toFixed(2))
      : 0;

    // 🌟 Standard ISO-8601 DateTime string (Ensures backend Prisma accepts payload without 400/500 errors)
    const nowIso = new Date().toISOString();

    const payload = {
      customerId: resolvedCustomerId || '',
      customerName,
      subtotal: Math.round(computedSubtotal * 100) / 100,
      discount: invoiceDiscount,
      total: Math.round(computedFinalTotal * 100) / 100,
      receivedAmount: Math.round(effectiveTender * 100) / 100,
      changeAmount: effectiveChangeAmount !== 0 ? Math.round(effectiveChangeAmount * 100) / 100 : 0,
      issueDate: nowIso,
      dueDate: nowIso,
      paymentMethod,
      status: effectiveStatus,
      items: invoiceItems,
    };

    try {
      let savedInvoiceNumber = invoiceNumber;

      if (editInvoiceId) {
        // Edit Mode — persist the update via PUT so the DB row is patched,
        // not duplicated as a new invoice.
        const resolved = await api.get<any>(`/invoices/${editInvoiceId}`);
        const resolvedInvoice = resolved?.data ?? resolved;
        const dbUuid = resolvedInvoice?.id || editInvoiceId;

        const editItems = items.map((item, index) => {
          const dbItemAtIndex = resolvedInvoice?.items?.[index];
          return {
            id: dbItemAtIndex?.id || item.id,
            ...invoiceItems[index],
          };
        });

        await api.put(`/invoices/${dbUuid}`, { ...payload, items: editItems });
        savedInvoiceNumber = resolvedInvoice?.invoiceNumber || invoiceNumber;
      } else {
        // New sale — real database write via the backend API.
        const response: any = await api.post('/invoices', payload);
        const savedInvoice = response?.data ?? response;
        savedInvoiceNumber = savedInvoice?.invoiceNumber || invoiceNumber;
      }

      // Only sync stock / clear cart / refresh cache after the write succeeds.
      applyInstantStockSync(items);
      playBeep('success');
      invalidateNextInvoiceNumberCache();
      loadNextInvoiceNumber().then(next => next && setDbNextInvoiceNumber(next));

      // ── Universal Checkout: notify every other live-synced terminal ──
      if (liveSyncEnabled && sessionCode) {
        liveSync.broadcastInvoiceSaved({
          invoiceNumber: savedInvoiceNumber,
          total: payload.total,
          finalizedBy: currentUser?.name || 'Admin User',
        });
      }

      clearCart();
      toast.success(
        `${t('quickCheckout.invoiceSaved')}: ${savedInvoiceNumber}. ${t('common.currency')} ${payload.total.toLocaleString()}`
      );

      if (editInvoiceId) {
        navigate('/invoices');
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || 'Failed to save invoice');
      playBeep('error');
    } finally {
      setIsProcessing(false);
    }
  }, [items, computedSubtotal, computedFinalTotal, computedDiscount, selectedCustomerId, paymentMethod, playBeep, t, isProcessing, receivedAmount, changeAmount, findCustomerById, dbNextInvoiceNumber, applyInstantStockSync, clearCart, editInvoiceId, navigate, liveSyncEnabled, sessionCode, liveSync, currentUser]);

  // Keyboard event handler (modified: removed qty field / F3 / arrow qty in search)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // ── DEFEND FORM FIELDS: If user is actively typing in an input, textarea,
      //    or contentEditable block, DO NOT trigger cart removal on Delete/Backspace!
      const target = e.target as HTMLElement;
      if (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable
      ) {
        // Allow native text erasure for Backspace/Delete; skip all cart logic.
        if (e.key === 'Delete' || e.key === 'Backspace') {
          return; // Safe bypass — let native text erasure happen
        }
      }

      const isInSearchInput = document.activeElement === searchInputRef.current;
      const isInDiscountInput = document.activeElement === discountInputRef.current;
      const isInReceivedInput = document.activeElement === receivedAmountInputRef.current;

      if (e.key === '?' && !isInSearchInput && !isInDiscountInput && !isInReceivedInput) {
        e.preventDefault();
        setShowShortcutMap(prev => !prev);
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key === 'ArrowLeft') {
        e.preventDefault();
        if (currentStep === 'review') {
          setCurrentStep('products');
          searchInputRef.current?.focus();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'ArrowRight') {
        e.preventDefault();
        if (currentStep === 'products' && items.length > 0) {
          setCurrentStep('review');
        }
        return;
      }

      switch (e.key) {
        case 'F2':
          e.preventDefault();
          setIsCartFocused(false);
          setIsPaymentFocused(false);
          setSelectedCartIndex(-1);
          setCurrentMode('search');
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
          break;

        case 'F4':
          e.preventDefault();
          if (items.length > 0) {
            setIsCartFocused(true);
            setIsPaymentFocused(false);
            setSelectedCartIndex(items.length - 1);
            setSelectedProductIndex(-1);
            setCurrentMode('cart');
            (document.activeElement as HTMLElement)?.blur();
            cartListRef.current?.focus?.({ preventScroll: true } as FocusOptions) ?? cartListRef.current?.focus();
            playBeep('add');
          }
          break;

        case 'F5':
          e.preventDefault();
          setIsCartFocused(false);
          setIsPaymentFocused(true);
          setCurrentMode('payment');
          (document.activeElement as HTMLElement)?.blur();
          paymentRef.current?.focus?.({ preventScroll: true } as FocusOptions) ?? paymentRef.current?.focus();
          playBeep('add');
          break;

        case 'F6':
          e.preventDefault();
          setIsCartFocused(false);
          setIsPaymentFocused(false);
          setCurrentMode('discount');
          discountInputRef.current?.focus();
          discountInputRef.current?.select();
          break;

        case 'F7':
          e.preventDefault();
          setIsCartFocused(false);
          setIsPaymentFocused(false);
          setCurrentMode('discount');
          receivedAmountInputRef.current?.focus();
          receivedAmountInputRef.current?.select();
          playBeep('add');
          break;

        case 'F8':
          e.preventDefault();
          setIsCartFocused(false);
          setIsPaymentFocused(false);
          setIsQuickAddMode(true);
          setQuickAddFocusField('name');
          setCurrentMode('search');
          setTimeout(() => {
            quickAddNameRef.current?.focus();
            quickAddNameRef.current?.select();
          }, 50);
          playBeep('add');
          break;

        case 'F9':
          e.preventDefault();
          if (items.length > 0) handleQuickSave();
          break;

        case 'F12':
          e.preventDefault();
          if (items.length > 0) handleCheckout();
          break;

        case 'Escape':
          e.preventDefault();
          if (showShortcutMap) {
            setShowShortcutMap(false);
          } else if (isQuickAddMode) {
            setIsQuickAddMode(false);
            setQuickAddName('');
            setQuickAddPrice(0);
            setQuickAddQty(1);
            setQuickAddFocusField('name');
            searchInputRef.current?.focus();
          } else if (isCartFocused) {
            setIsCartFocused(false);
            setSelectedCartIndex(-1);
            setCurrentMode('search');
            searchInputRef.current?.focus();
          } else if (isPaymentFocused) {
            setIsPaymentFocused(false);
            setCurrentMode('search');
            searchInputRef.current?.focus();
          } else if (productSearch) {
            setProductSearch('');
            setSelectedProductIndex(-1);
          } else if (showShortcuts) {
            setShowShortcuts(false);
          }
          break;

        case 'Delete':
          // Extra safety: also guard by activeElement refs (belt-and-suspenders)
          if (
            items.length > 0 &&
            !isInSearchInput &&
            !isInDiscountInput &&
            !isInReceivedInput
          ) {
            e.preventDefault();
            const itemToRemove = isCartFocused && selectedCartIndex >= 0
              ? items[selectedCartIndex]
              : items[items.length - 1];
            removeItem(itemToRemove.id);
            if (isCartFocused) {
              if (items.length <= 1) {
                setIsCartFocused(false);
                setSelectedCartIndex(-1);
                searchInputRef.current?.focus();
              } else {
                setSelectedCartIndex(Math.max(0, selectedCartIndex - 1));
              }
            }
          }
          break;

        case 'ArrowDown':
          if (isCartFocused && items.length > 0) {
            e.preventDefault();
            setSelectedCartIndex((prev) => prev < items.length - 1 ? prev + 1 : prev);
          } else if (filteredProducts.length > 0 && isInSearchInput) {
            e.preventDefault();
            const nextIndex = activeMainSearchIndex < filteredProducts.length - 1 ? activeMainSearchIndex + 1 : activeMainSearchIndex;
            setActiveMainSearchIndex(nextIndex);
            // Also sync selectedProductIndex for mobile visual highlighting
            setSelectedProductIndex(nextIndex);
          }
          break;

        case 'ArrowUp':
          if (isCartFocused && items.length > 0) {
            e.preventDefault();
            setSelectedCartIndex((prev) => prev > 0 ? prev - 1 : 0);
          } else if (filteredProducts.length > 0 && isInSearchInput) {
            e.preventDefault();
            const nextIndex = activeMainSearchIndex > 0 ? activeMainSearchIndex - 1 : 0;
            setActiveMainSearchIndex(nextIndex);
            // Also sync selectedProductIndex for mobile visual highlighting
            setSelectedProductIndex(nextIndex);
          }
          break;

        case 'ArrowLeft':
          e.preventDefault();
          if (isCartFocused && items.length > 0 && selectedCartIndex >= 0) {
            const item = items[selectedCartIndex];
            if (item) {
              updateItemQuantity(item.id, decrementQuantity(item.quantity, 0.01));
            }
          } else if (isPaymentFocused) {
            handleSelectCash();
          }
          break;

        case 'ArrowRight':
          e.preventDefault();
          if (isCartFocused && items.length > 0 && selectedCartIndex >= 0) {
            const item = items[selectedCartIndex];
            if (item) {
              updateItemQuantity(item.id, incrementQuantity(item.quantity));
            }
          } else if (isPaymentFocused) {
            handleSelectCredit();
          }
          break;

        case 'Enter':
          if (isQuickAddMode) {
            e.preventDefault();
            addQuickAddItem();
          } else if (isInSearchInput && filteredProducts.length > 0) {
            e.preventDefault();
            const useIndex = activeMainSearchIndex >= 0 ? activeMainSearchIndex : (selectedProductIndex >= 0 ? selectedProductIndex : 0);
            const productToSelect = filteredProducts[useIndex];
            if (productToSelect) {
              if (productToSelect.stock > 0) {
                addOneToCart(productToSelect);
                playBeep('add');
                toast.success(`${productToSelect.displayName} ${t('quickCheckout.addedToCart')}`, { autoClose: 1500 });
              } else {
                playBeep('error');
                toast.error(t('quickCheckout.insufficientStock'));
              }
            }
          }
          break;

        case 'Tab':
          if (isQuickAddMode) {
            e.preventDefault();
            if (e.shiftKey) {
              if (quickAddFocusField === 'qty') {
                setQuickAddFocusField('displayPrice');
                quickAddDisplayPriceRef.current?.focus();
              } else if (quickAddFocusField === 'displayPrice') {
                setQuickAddFocusField('price');
                quickAddPriceRef.current?.focus();
              } else if (quickAddFocusField === 'price') {
                setQuickAddFocusField('name');
                quickAddNameRef.current?.focus();
              } else {
                setQuickAddFocusField('qty');
                quickAddQtyRef.current?.focus();
              }
            } else {
              if (quickAddFocusField === 'name') {
                setQuickAddFocusField('price');
                quickAddPriceRef.current?.focus();
              } else if (quickAddFocusField === 'price') {
                setQuickAddFocusField('displayPrice');
                quickAddDisplayPriceRef.current?.focus();
              } else if (quickAddFocusField === 'displayPrice') {
                setQuickAddFocusField('qty');
                quickAddQtyRef.current?.focus();
              } else {
                setQuickAddFocusField('name');
                quickAddNameRef.current?.focus();
              }
            }
          }
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [items, productSearch, filteredProducts, selectedProductIndex, selectedCartIndex, isCartFocused, isPaymentFocused, showShortcuts, showShortcutMap, currentStep, handleCheckout, handleQuickSave, removeItem, addOneToCart, updateItemQuantity, playBeep, t, incrementQuantity, decrementQuantity, isQuickAddMode, quickAddFocusField, addQuickAddItem]);

  // Auto-focus search on mount
  useEffect(() => {
    if (!isMobile) {
      searchInputRef.current?.focus();
    }
  }, [isMobile]);

  // Active-scroll synchronization
  useEffect(() => {
    if (isCartFocused && selectedCartIndex >= 0) {
      const itemElement = cartItemRefs.current.get(selectedCartIndex);
      if (itemElement) {
        itemElement.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      }
    }
  }, [selectedCartIndex, isCartFocused]);

  useEffect(() => {
    if (selectedProductIndex >= 0) {
      const itemElement = productItemRefs.current.get(selectedProductIndex);
      if (itemElement) {
        itemElement.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      }
    }
  }, [selectedProductIndex]);

  // Auto-scroll category popover active item into view
  useEffect(() => {
    if (activeCategoryItemRef.current) {
      activeCategoryItemRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
      });
    }
  }, [activeCategoryItemIndex]);
  const isDark = theme === 'dark';

  const columnConfigs: ColumnResizeConfig[] = useMemo(() => [
    { key: 'product', defaultWidth: 18, minWidth: 10, maxWidth: 32 },
    { key: 'cost', defaultWidth: 8, minWidth: 5, maxWidth: 14 },
    { key: 'last', defaultWidth: 8, minWidth: 5, maxWidth: 14 },
    { key: 'sales', defaultWidth: 10, minWidth: 6, maxWidth: 16 },
    { key: 'display', defaultWidth: 10, minWidth: 6, maxWidth: 16 },
    { key: 'stock', defaultWidth: 8, minWidth: 5, maxWidth: 14 },
    { key: 'qty', defaultWidth: 10, minWidth: 6, maxWidth: 16 },
    { key: 'subtotal', defaultWidth: 14, minWidth: 8, maxWidth: 20 },
  ], []);
  const {
    getGridTemplateColumns,
    getResizeHandlerProps,
    isResizing,
    resetWidths,
  } = useColumnResize(columnConfigs);

  const stepIndex = currentStep === 'products' ? 1 : 2;
  const canProceedToReview = items.length > 0;

  // ==================== MOBILE LAYOUT ====================
  if (isMobile) {
    return (
      <div className={`min-h-screen ${isDark ? 'bg-slate-900' : 'bg-slate-50'} pb-40`}>
        <ShortcutMapOverlay
          isOpen={showShortcutMap}
          onClose={() => setShowShortcutMap(false)}
          currentStep={currentStep === 'products' ? 'products' : 'review'}
          currentMode={currentMode}
          isQuickCheckout={true}
          stepIndex={stepIndex}
          totalSteps={1}
        />

        <div className={`sticky top-0 z-50 px-3 py-2.5 ${isDark ? 'bg-slate-800/98 backdrop-blur-lg border-b border-slate-700/50' : 'bg-slate-50/98 backdrop-blur-lg border-b border-slate-200 shadow-sm'}`}>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <button
                onClick={() => navigate('/invoices')}
                className={`p-2 -ml-1 rounded-xl transition-all active:scale-95 ${isDark ? 'active:bg-slate-700' : 'active:bg-slate-100'}`}
              >
                <ArrowLeft className={`w-5 h-5 ${isDark ? 'text-slate-400' : 'text-slate-600'}`} />
              </button>
              <div className="w-9 h-9 bg-gradient-to-br from-amber-500 to-orange-500 rounded-xl flex items-center justify-center shadow-lg shadow-amber-500/30">
                <Zap className="w-4 h-4 text-white" />
              </div>
              <div>
                <h1 className={`text-base font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>
                  {t('quickCheckout.title')}
                </h1>
                <div className="flex items-center gap-2 mt-0.5">
                  {/* ── TRIPLE CHECKBOX FILTER ROW (Mobile) ── */}
                  <label className={`flex items-center gap-1 cursor-pointer select-none text-[9px] font-semibold ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                    <input
                      type="checkbox"
                      checked={searchBarcode}
                      onChange={e => setSearchBarcode(e.target.checked)}
                      className="accent-amber-500 w-2.5 h-2.5 rounded"
                    />
                    Barcode
                  </label>
                  <label className={`flex items-center gap-1 cursor-pointer select-none text-[9px] font-semibold ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                    <input
                      type="checkbox"
                      checked={searchByKey}
                      onChange={e => setSearchByKey(e.target.checked)}
                      className="accent-amber-500 w-2.5 h-2.5 rounded"
                    />
                    Search Key
                  </label>
                  <label className={`flex items-center gap-1 cursor-pointer select-none text-[9px] font-semibold ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                    <input
                      type="checkbox"
                      checked={searchByName}
                      onChange={e => setSearchByName(e.target.checked)}
                      className="accent-amber-500 w-2.5 h-2.5 rounded"
                    />
                    Product Name
                  </label>
                  <label className={`flex items-center gap-1 cursor-pointer select-none text-[9px] font-semibold ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                    <input
                      type="checkbox"
                      checked={searchByNo}
                      onChange={e => setSearchByNo(e.target.checked)}
                      className="accent-amber-500 w-2.5 h-2.5 rounded"
                    />
                    Product No
                  </label>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1">
              <button
                onClick={() => setSoundEnabled(!soundEnabled)}
                className={`p-2 rounded-xl transition-all active:scale-95 ${soundEnabled ? 'text-emerald-500' : isDark ? 'text-slate-500' : 'text-slate-400'}`}
              >
                {soundEnabled ? <Volume2 className="w-5 h-5" /> : <VolumeX className="w-5 h-5" />}
              </button>
              <button
                onClick={clearCart}
                disabled={items.length === 0}
                className={`p-2 rounded-xl transition-all active:scale-95 disabled:opacity-30 text-red-500`}
              >
                <RotateCcw className="w-5 h-5" />
              </button>
            </div>
          </div>
        </div>

        <div className={`sticky top-[52px] z-40 px-3 py-2 ${isDark ? 'bg-slate-900/98 backdrop-blur-lg' : 'bg-slate-50/98 backdrop-blur-lg'}`}>
          {/* ── REMOVED: pending product notification ── */}

          <div className="flex gap-2">
            <div className="flex-1 relative">
              <div className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none">
                <ScanLine className={`w-4 h-4 ${mobileSearchFocused ? 'text-amber-500' : isDark ? 'text-slate-500' : 'text-slate-400'}`} />
              </div>
              <input
                ref={searchInputRef}
                type="text"
                inputMode="search"
                placeholder={t('quickCheckout.searchPlaceholder')}
                value={productSearch}
                onChange={(e) => {
                  e.stopPropagation();
                  (e.nativeEvent as Event).stopImmediatePropagation?.();
                  const val = e.target.value;
                  if (handleBarcodeScanDispatch(val)) return;
                  const parsed = parseScanInput(val);
                  if (parsed?.qty && parsed?.code) {
                    const match = inventoryItems.find(
                      (inv) => inv.barcode === parsed.code || inv.searchKey.toLowerCase() === parsed.code.toLowerCase()
                    );
                    if (match) {
                      const sinhalaName = match.nameSinhala || match.nameSi || match.name;
                      const fp: FlattenedProduct = {
                        flatId: match.id,
                        product: { nameAlt: sinhalaName, sku: match.searchKey, category: match.productCategory } as any,
                        variant: undefined,
                        displayName: match.name,
                        displaySku: match.searchKey,
                        displayBarcode: match.barcode,
                        costPrice: match.cost,
                        wholesalePrice: match.displayPrice,
                        retailPrice: match.salesPrice,
                        discountedPrice: undefined,
                        hasDiscount: false,
                        stock: match.storeQty,
                        minStock: 0,
                        isVariant: false,
                        variantLabel: undefined,
                      } as FlattenedProduct;
                      addProductToCart(fp, parsed.qty);
                      setProductSearch('');
                      return;
                    }
                    setProductSearch(parsed.code);
                    return;
                  }
                  setProductSearch(val);
                  setSelectedProductIndex(-1);
                  setActiveMainSearchIndex(-1);
                }}
                onKeyDown={(e) => {
                  // Let arrow keys, Enter, and Escape pass through to window-level handler
                  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape'].includes(e.key)) {
                    e.stopPropagation();
                    (e.nativeEvent as Event).stopImmediatePropagation?.();
                  }
                }}
                onKeyUp={(e) => {
                  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape'].includes(e.key)) {
                    e.stopPropagation();
                    (e.nativeEvent as Event).stopImmediatePropagation?.();
                  }
                }}
                onFocus={() => {
                  setMobileSearchFocused(true);
                  setIsCartFocused(false);
                  setSelectedCartIndex(-1);
                  setIsPaymentFocused(false);
                }}
                onBlur={() => setTimeout(() => setMobileSearchFocused(false), 200)}
                className={`w-full pl-9 pr-9 py-2 text-sm border-2 rounded-xl focus:outline-none transition-all ${mobileSearchFocused
                    ? isDark
                      ? 'border-amber-500 bg-slate-800 text-white ring-2 ring-amber-500/20'
                      : 'border-amber-500 bg-white text-slate-900 ring-2 ring-amber-100'
                    : isDark
                      ? 'border-slate-700 bg-slate-800/80 text-white placeholder-slate-500'
                      : 'border-slate-200 bg-white text-slate-900 placeholder-slate-400'
                  }`}
              />
              {productSearch && (
                <button
                  onClick={() => { setProductSearch(''); }}
                  className={`absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-xl active:scale-95 ${isDark ? 'active:bg-slate-700 text-slate-400' : 'active:bg-slate-200 text-slate-500'}`}
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
            {/* ── REMOVED: Quantity field next to search ── */}
          </div>
        </div>

        {(filteredProducts.length > 0 || (productSearch && filteredProducts.length === 0)) && (
          <div className="px-3 mb-2">
            <div className={`rounded-xl border overflow-hidden ${isDark ? 'border-slate-700 bg-slate-800/50' : 'border-slate-200 bg-white shadow-sm'}`}>
              {/* Header Bar with Result Count and Quick Sort Toggles */}
              <div className={`px-2.5 py-1.5 border-b flex items-center justify-between gap-1 text-[10px] flex-shrink-0 ${
                isDark ? 'bg-slate-900 border-slate-700 text-slate-400' : 'bg-slate-50 border-slate-200 text-slate-600'
              }`}>
                <div className="flex items-center gap-1 font-semibold">
                  <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${
                    isDark ? 'bg-slate-800 text-amber-400 border border-slate-700' : 'bg-white text-amber-600 border border-slate-200 shadow-xs'
                  }`}>
                    {filteredProducts.length}
                  </span>
                  <span>{filteredProducts.length === 1 ? 'item' : 'items'}</span>
                </div>

                {/* Quick Sort Controls [ Dimension | Price | Name ] */}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (searchSortMode === 'dimension') {
                        setSearchSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
                      } else {
                        setSearchSortMode('dimension');
                        setSearchSortOrder('asc');
                      }
                    }}
                    className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold transition-all border cursor-pointer ${
                      searchSortMode === 'dimension'
                        ? 'bg-amber-500/20 border-amber-500/50 text-amber-400 shadow-xs'
                        : isDark
                          ? 'bg-slate-800/80 border-slate-700 text-slate-400'
                          : 'bg-white border-slate-200 text-slate-600'
                    }`}
                  >
                    <Ruler className="w-2.5 h-2.5 text-amber-400" />
                    <span>Dimension</span>
                    {searchSortMode === 'dimension' && (
                      <span className="text-[8px]">{searchSortOrder === 'asc' ? '↑' : '↓'}</span>
                    )}
                  </button>

                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (searchSortMode === 'price') {
                        setSearchSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
                      } else {
                        setSearchSortMode('price');
                        setSearchSortOrder('asc');
                      }
                    }}
                    className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold transition-all border cursor-pointer ${
                      searchSortMode === 'price'
                        ? 'bg-amber-500/20 border-amber-500/50 text-amber-400 shadow-xs'
                        : isDark
                          ? 'bg-slate-800/80 border-slate-700 text-slate-400'
                          : 'bg-white border-slate-200 text-slate-600'
                    }`}
                  >
                    <Banknote className="w-2.5 h-2.5 text-emerald-400" />
                    <span>Price</span>
                    {searchSortMode === 'price' && (
                      <span className="text-[8px]">{searchSortOrder === 'asc' ? '↑' : '↓'}</span>
                    )}
                  </button>

                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (searchSortMode === 'alphabetical') {
                        setSearchSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
                      } else {
                        setSearchSortMode('alphabetical');
                        setSearchSortOrder('asc');
                      }
                    }}
                    className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold transition-all border cursor-pointer ${
                      searchSortMode === 'alphabetical'
                        ? 'bg-amber-500/20 border-amber-500/50 text-amber-400 shadow-xs'
                        : isDark
                          ? 'bg-slate-800/80 border-slate-700 text-slate-400'
                          : 'bg-white border-slate-200 text-slate-600'
                    }`}
                  >
                    <ArrowDownAZ className="w-2.5 h-2.5 text-blue-400" />
                    <span>Name</span>
                    {searchSortMode === 'alphabetical' && (
                      <span className="text-[8px]">{searchSortOrder === 'asc' ? '↑' : '↓'}</span>
                    )}
                  </button>
                </div>
              </div>

              {filteredProducts.length > 0 ? (
                <div className="max-h-[40vh] overflow-y-auto">
                  {filteredProducts.map((flatProduct, index) => (
                    <button
                      key={flatProduct.flatId}
                      ref={(el) => {
                        if (el) productItemRefs.current.set(index, el);
                        else productItemRefs.current.delete(index);
                      }}
                      onClick={() => {
                        if (flatProduct.stock > 0) {
                          addOneToCart(flatProduct);
                          setProductSearch('');
                          setSelectedProductIndex(-1);
                          playBeep('add');
                          toast.success(`${flatProduct.displayName} ${t('quickCheckout.addedToCart')}`, { autoClose: 1500 });
                        } else {
                          playBeep('error');
                          toast.error(t('quickCheckout.insufficientStock'));
                        }
                      }}
                      className={`w-full flex items-center gap-2 p-2.5 text-left transition-all active:scale-[0.98] border-b last:border-b-0 ${index === selectedProductIndex
                          ? isDark ? 'bg-amber-500/20' : 'bg-amber-50'
                          : isDark ? 'active:bg-slate-700/70 border-slate-700/50' : 'active:bg-slate-50 border-slate-100'
                        }`}
                    >
                      <div className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${isDark ? 'bg-slate-700' : 'bg-slate-100'}`}>
                        <Package className={`w-4 h-4 ${isDark ? 'text-slate-400' : 'text-slate-500'}`} />
                      </div>
                      <div className="flex-1 min-w-0">
                        <ProductNameTooltip name={flatProduct.displayName} nameSi={(flatProduct.product as any)?.nameAlt}>
                          <p className={`font-semibold text-xs truncate ${isDark ? 'text-white' : 'text-slate-900'}`}>
                            {isSinhala ? (flatProduct.product.nameAlt || flatProduct.displayName) : flatProduct.displayName}
                          </p>
                        </ProductNameTooltip>
                        <div className="flex items-center gap-2 mt-0.5">
                          <span className={`text-[10px] ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                            {flatProduct.displaySku}
                          </span>
                          <span className={`text-[10px] px-1 py-0.5 rounded ${flatProduct.stock > 10
                              ? 'bg-emerald-500/10 text-emerald-500'
                              : flatProduct.stock > 0
                                ? 'bg-amber-500/10 text-amber-500'
                                : 'bg-red-500/10 text-red-500'
                            }`}>
                            {flatProduct.stock}
                          </span>
                        </div>
                      </div>
                      <div className="text-right flex-shrink-0">
                        {flatProduct.hasDiscount && flatProduct.discountedPrice ? (
                          <>
                            <p className={`text-[10px] line-through ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                              Rs. {flatProduct.retailPrice.toLocaleString()}
                            </p>
                            <p className="text-xs font-bold text-pink-500">
                              Rs. {flatProduct.discountedPrice.toLocaleString()}
                            </p>
                          </>
                        ) : (
                          <p className={`text-xs font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>
                            Rs. {flatProduct.retailPrice.toLocaleString()}
                          </p>
                        )}
                      </div>
                      {/* ── INLINE QUANTITY CONTROLS (mobile search) ── */}
                      <div className={`flex items-center gap-0.5 p-0.5 rounded-lg flex-shrink-0 ${isDark ? 'bg-slate-700/50' : 'bg-slate-100'}`}>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            e.preventDefault();
                            const currentQty = getItemCartQuantity(items, flatProduct.flatId);
                            if (currentQty > 0) {
                              const cartItem = items.find(i => i.productId === flatProduct.flatId);
                              if (cartItem) {
                                const newQty = decrementQuantity(cartItem.quantity, 0.01);
                                if (newQty <= 0) {
                                  removeItem(cartItem.id);
                                } else {
                                  updateItemQuantity(cartItem.id, newQty);
                                }
                              }
                            }
                          }}
                          className={`w-5 h-5 rounded flex items-center justify-center text-[8px] font-bold transition-all ${getItemCartQuantity(items, flatProduct.flatId) > 0
                              ? isDark ? 'bg-slate-700 hover:bg-slate-600 text-white' : 'bg-white hover:bg-slate-200 text-slate-700 shadow-sm'
                              : isDark ? 'text-slate-600 cursor-default' : 'text-slate-300 cursor-default'
                            }`}
                          disabled={getItemCartQuantity(items, flatProduct.flatId) <= 0}
                        >
                          <Minus className="w-2.5 h-2.5" />
                        </button>
                        <span className={`w-5 text-center font-bold text-[9px] tabular-nums ${getItemCartQuantity(items, flatProduct.flatId) > 0
                            ? 'text-amber-500'
                            : isDark ? 'text-slate-500' : 'text-slate-400'
                          }`}>
                          {getItemCartQuantity(items, flatProduct.flatId)}
                        </span>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            e.preventDefault();
                            if (flatProduct.stock > 0) {
                              addProductToCart(flatProduct, 1);
                              playBeep('add');
                            } else {
                              playBeep('error');
                              toast.error(t('quickCheckout.insufficientStock'));
                            }
                          }}
                          className={`w-5 h-5 rounded flex items-center justify-center text-[8px] font-bold transition-all ${isDark
                              ? 'bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-400'
                              : 'bg-emerald-100 hover:bg-emerald-200 text-emerald-700'
                            }`}
                        >
                          <Plus className="w-2.5 h-2.5" />
                        </button>
                      </div>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="p-6 text-center">
                  <Package className={`w-10 h-10 mx-auto mb-2 ${isDark ? 'text-slate-600' : 'text-slate-300'}`} />
                  <p className={isDark ? 'text-slate-400' : 'text-slate-500'}>
                    {t('quickCheckout.noProductsFound')}
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="px-3 pb-4">
          <div className={`rounded-xl border flex flex-col min-h-[300px] ${isDark ? 'bg-slate-800/30 border-slate-700/50' : 'bg-white border-slate-200 shadow-sm'}`}>
            <div className={`flex items-center justify-between px-3 py-2 border-b shrink-0 ${isDark ? 'border-slate-700/50' : 'border-slate-100'}`}>
              <h2 className={`font-bold flex items-center gap-1.5 text-sm ${isDark ? 'text-white' : 'text-slate-900'}`}>
                <ShoppingCart className="w-4 h-4" />
                {t('quickCheckout.cartItems')}
              </h2>
              <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${items.length > 0
                  ? 'bg-gradient-to-r from-amber-500 to-orange-500 text-white'
                  : isDark ? 'bg-slate-700 text-slate-400' : 'bg-slate-100 text-slate-500'
                }`}>
                {items.reduce((sum, i) => sum + i.quantity, 0)}
              </span>
            </div>

            {items.length === 0 ? (
              <div className={`flex-1 flex flex-col items-center justify-center py-8 px-4 ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                <div className={`w-14 h-14 rounded-2xl flex items-center justify-center mb-3 ${isDark ? 'bg-slate-800' : 'bg-slate-100'}`}>
                  <ShoppingCart className="w-7 h-7 opacity-40" />
                </div>
                <p className="text-sm font-medium">{t('quickCheckout.emptyCart')}</p>
                <p className="text-[11px] mt-1 text-center">{t('quickCheckout.scanOrSearch')}</p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-700/50">
                {items.map((item, index) => (
                  <div
                    key={item.id}
                    onTouchStart={(e) => handleTouchStart(e, item.id)}
                    onTouchMove={handleTouchMove}
                    onTouchEnd={handleTouchEnd}
                    style={{
                      transform: swipedItemId === item.id ? `translateX(${touchDeltaX}px)` : 'translateX(0)',
                      transition: swipedItemId === item.id ? 'none' : 'transform 0.2s ease-out',
                    }}
                    className={`relative p-2.5 ${swipedItemId === item.id && touchDeltaX < -30
                        ? isDark ? 'bg-red-500/20' : 'bg-red-50'
                        : swipedItemId === item.id && touchDeltaX > 30
                          ? isDark ? 'bg-emerald-500/20' : 'bg-emerald-50'
                          : ''
                      }`}
                  >
                    {swipedItemId === item.id && touchDeltaX < -30 && (
                      <div className="absolute right-3 top-1/2 -translate-y-1/2 text-red-500">
                        <Trash2 className="w-5 h-5" />
                      </div>
                    )}
                    {swipedItemId === item.id && touchDeltaX > 30 && (
                      <div className="absolute left-3 top-1/2 -translate-y-1/2 text-emerald-500">
                        <Plus className="w-5 h-5" />
                      </div>
                    )}

                    <div className="flex items-center gap-2">
                      <div className="flex-1 min-w-0">
                        <ProductNameTooltip name={item.productName} nameSinhala={item.productNameSi}>
                          <p className={`font-semibold text-xs truncate ${isDark ? 'text-white' : 'text-slate-900'}`}>
                            {isSinhala ? (item.productNameSi || item.productName) : item.productName}
                          </p>
                        </ProductNameTooltip>
                        <div className={`text-xs flex items-center gap-1.5 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                          {item.unitPrice !== item.originalPrice && (
                            <span className="line-through text-[10px]">
                              Rs. {item.originalPrice.toLocaleString()}
                            </span>
                          )}
                          <span className={item.unitPrice !== item.originalPrice ? 'text-emerald-500 font-medium' : ''}>
                            Rs. {item.unitPrice.toLocaleString()}
                          </span>
                          <span>× {item.quantity}</span>
                        </div>
                      </div>

                      <div className={`flex items-center gap-0.5 p-0.5 rounded-lg ${isDark ? 'bg-slate-700/50' : 'bg-slate-100'}`}>
                        <button
                          onClick={(e) => { e.stopPropagation(); updateItemQuantity(item.id, decrementQuantity(item.quantity, 0.01)); }}
                          className={`w-6 h-6 rounded-md flex items-center justify-center transition-all active:scale-90 ${isDark ? 'active:bg-slate-600 text-slate-300' : 'active:bg-slate-200 text-slate-600'
                            }`}
                        >
                          <Minus className="w-3 h-3" />
                        </button>
                        <span className={`w-6 text-center font-bold text-xs ${isDark ? 'text-white' : 'text-slate-900'}`}>
                          {item.quantity}
                        </span>
                        <button
                          onClick={(e) => { e.stopPropagation(); updateItemQuantity(item.id, incrementQuantity(item.quantity)); }}
                          className={`w-6 h-6 rounded-md flex items-center justify-center transition-all active:scale-90 ${isDark ? 'active:bg-slate-600 text-slate-300' : 'active:bg-slate-200 text-slate-600'
                            }`}
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                      </div>

                      <p className={`w-16 text-right font-bold text-xs ${isDark ? 'text-white' : 'text-slate-900'}`}>
                        Rs. {item.total.toLocaleString()}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className={`fixed bottom-0 left-0 right-0 z-50 ${isDark ? 'bg-slate-800/98 backdrop-blur-xl border-t border-slate-700' : 'bg-white/98 backdrop-blur-xl border-t border-slate-200 shadow-2xl'}`}>
          <div className="flex justify-center pt-1.5 pb-0.5">
            <div className={`w-8 h-0.5 rounded-full ${isDark ? 'bg-slate-600' : 'bg-slate-300'}`} />
          </div>

          <div className="px-3 pb-2 space-y-1.5">
            {/* ── Mobile Walk-in Due Safeguard ── */}
            {hasWalkInCreditRisk && (
              <div className={`p-2 rounded-lg border flex items-center justify-between gap-1.5 ${
                isDark ? 'bg-amber-500/10 border-amber-500/40 text-amber-300' : 'bg-amber-50 border-amber-300 text-amber-900'
              }`}>
                <div className="flex items-center gap-1.5 min-w-0">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                  <span className="text-[10px] font-bold truncate">
                    {isSinhala ? `Walk-in හිඟ: Rs. ${walkInDueBalance.toFixed(2)}` : `Walk-in Due: Rs. ${walkInDueBalance.toFixed(2)}`}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleSelectCash}
                  className="px-2 py-1 rounded text-[9px] font-extrabold bg-amber-500 hover:bg-amber-600 text-slate-950 flex-shrink-0 shadow-sm transition-all active:scale-95"
                >
                  {isSinhala ? 'Auto-fill Total' : 'Auto-fill Total'}
                </button>
              </div>
            )}

            {/* ── Mobile Customer Previous Due Balance ── */}
            {previousDueBalance > 0 && (
              <div className={`p-2 rounded-lg border flex items-center justify-between gap-1.5 ${
                isDark ? 'bg-amber-500/10 border-amber-500/40 text-amber-300' : 'bg-amber-50 border-amber-300 text-amber-900'
              }`}>
                <div className="flex items-center gap-1.5 min-w-0">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                  <span className="text-[10px] font-bold truncate">
                    පෙර හිඟ මුදල
                  </span>
                </div>
                <span className="text-[11px] font-bold font-mono tabular-nums text-amber-500">
                  Rs. {previousDueBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>
            )}

            <div className="grid grid-cols-2 gap-1.5">
              <div className={`flex rounded-lg overflow-hidden border ${isDark ? 'border-slate-700' : 'border-slate-200'}`}>
                <button
                  onClick={handleSelectCash}
                  className={`flex-1 flex items-center justify-center gap-1 py-2 text-xs font-medium transition-all ${paymentMethod === 'cash'
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white'
                      : isDark ? 'bg-slate-700/50 text-slate-400' : 'bg-slate-50 text-slate-600'
                    }`}
                >
                  <Banknote className="w-3.5 h-3.5" />
                  {t('invoice.cash')}
                </button>
                <button
                  onClick={handleSelectCredit}
                  className={`flex-1 flex items-center justify-center gap-1 py-2 text-xs font-medium transition-all ${paymentMethod === 'credit'
                      ? 'bg-gradient-to-r from-blue-500 to-cyan-500 text-white'
                      : isDark ? 'bg-slate-700/50 text-slate-400' : 'bg-slate-50 text-slate-600'
                    }`}
                >
                  <CreditCard className="w-3.5 h-3.5" />
                  {t('quickCheckout.credit')}
                </button>
              </div>

              <div className={`flex items-center gap-1.5 px-2 rounded-lg border ${isDark ? 'border-slate-700 bg-slate-700/50' : 'border-slate-200 bg-slate-50'}`}>
                <Percent className={`w-3 h-3 flex-shrink-0 ${isDark ? 'text-slate-400' : 'text-slate-500'}`} />
                <input
                  ref={discountInputRef}
                  type="number"
                  inputMode="decimal"
                  min="0"
                  max={computedSubtotal}
                  value={discount || ''}
                  onChange={(e) => setDiscount(Math.max(0, parseFloat(e.target.value) || 0))}
                  placeholder={t('quickCheckout.discount')}
                  className={`flex-1 py-2 text-xs font-medium bg-transparent focus:outline-none ${isDark ? 'text-white placeholder-slate-500' : 'text-slate-900 placeholder-slate-400'}`}
                />
              </div>

              <div className={`flex items-center gap-1.5 px-2 rounded-lg border ${isDark ? 'border-slate-700 bg-green-900/20' : 'border-green-200 bg-green-50'}`}>
                <Banknote className={`w-3 h-3 flex-shrink-0 ${isDark ? 'text-green-400' : 'text-green-500'}`} />
                <input
                  ref={receivedAmountInputRef}
                  type="number"
                  inputMode="decimal"
                  min="0"
                  value={receivedAmount || ''}
                  onChange={(e) => handleReceivedAmountChange(e.target.value)}
                  placeholder={t('invoice.receivedAmount')}
                  className={`flex-1 py-2 text-xs font-medium bg-transparent focus:outline-none ${isDark ? 'text-white placeholder-slate-500' : 'text-slate-900 placeholder-slate-400'}`}
                />
                {(receivedAmount > 0 || paymentMethod === 'credit') && (
                  <span className={`text-xs font-bold ${paymentMethod === 'cash' && changeAmount >= 0 && dueAmount === 0 ? 'text-green-500' : 'text-amber-400'}`}>
                    {paymentMethod === 'cash' && changeAmount >= 0 && dueAmount === 0 ? `Δ ${changeAmount.toLocaleString()}` : `Due: ${dueAmount.toLocaleString()}`}
                  </span>
                )}
              </div>

              <button
                onClick={handleCheckout}
                disabled={items.length === 0 || isProcessing}
                className={`py-2 rounded-lg font-bold text-xs flex items-center justify-center gap-1.5 transition-all active:scale-[0.98] ${items.length > 0
                    ? 'bg-gradient-to-r from-amber-500 to-orange-500 text-white shadow-lg shadow-amber-500/30'
                    : isDark ? 'bg-slate-700 text-slate-500 cursor-not-allowed' : 'bg-slate-200 text-slate-400 cursor-not-allowed'
                  }`}
              >
                {isProcessing ? (
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <>
                    <Sparkles className="w-3.5 h-3.5" />
                    {t('quickCheckout.checkoutAndPrint')}
                  </>
                )}
              </button>
            </div>
            {/* ── Update Invoice button (mobile, visible only in Edit Mode) ── */}
            {editInvoiceId && (
              <div className="mt-1.5">
                <button
                  onClick={handleUpdateInvoice}
                  disabled={items.length === 0 || isProcessing}
                  className={`w-full py-2 rounded-lg font-bold text-xs flex items-center justify-center gap-1.5 transition-all active:scale-[0.98] ${items.length > 0
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow-lg shadow-emerald-500/30'
                      : isDark ? 'bg-slate-700 text-slate-500 cursor-not-allowed' : 'bg-slate-200 text-slate-400 cursor-not-allowed'
                    }`}
                >
                  <CheckCircle className="w-3.5 h-3.5" />
                  {t('quickCheckout.updateInvoice')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ==================== DESKTOP LAYOUT (optimized) ====================
  return (
    <div className={`min-h-screen ${isDark ? 'bg-slate-900' : 'bg-slate-50'}`}>
      <ShortcutMapOverlay
        isOpen={showShortcutMap}
        onClose={() => setShowShortcutMap(false)}
        currentStep={currentStep === 'products' ? 'products' : 'review'}
        currentMode={currentMode}
        isQuickCheckout={true}
        stepIndex={stepIndex}
        totalSteps={1}
      />

      {/* Compact toolbar */}
      <div className={`sticky top-0 z-10 px-3 py-1.5 ${isDark ? 'bg-slate-800/95 backdrop-blur border-b border-slate-700/50' : 'bg-slate-50/95 backdrop-blur border-b border-slate-200 shadow-sm'}`}>
        <div className="flex items-center justify-between w-full">
          <div className="flex items-center gap-2">
            <button
              onClick={() => navigate('/invoices')}
              className={`p-1.5 rounded-lg transition-colors ${isDark ? 'hover:bg-slate-700 text-slate-400' : 'hover:bg-slate-100 text-slate-600'}`}
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div className="w-7 h-7 bg-gradient-to-br from-amber-500 to-orange-500 rounded-lg flex items-center justify-center shadow shadow-amber-500/20">
              <Zap className="w-4 h-4 text-white" />
            </div>
            <span className={`text-sm font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>
              {t('quickCheckout.title')}
            </span>
            <div className="flex items-center gap-2 ml-2">
              {/* ── TRIPLE CHECKBOX FILTER ROW (Desktop) ── */}
              <label className={`flex items-center gap-1 cursor-pointer select-none text-[10px] font-semibold ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                <input
                  type="checkbox"
                  checked={searchBarcode}
                  onChange={e => setSearchBarcode(e.target.checked)}
                  className="accent-amber-500 w-3 h-3 rounded"
                />
                Barcode
              </label>
              <label className={`flex items-center gap-1 cursor-pointer select-none text-[10px] font-semibold ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                <input
                  type="checkbox"
                  checked={searchByKey}
                  onChange={e => setSearchByKey(e.target.checked)}
                  className="accent-amber-500 w-3 h-3 rounded"
                />
                Search Key
              </label>
              <label className={`flex items-center gap-1 cursor-pointer select-none text-[10px] font-semibold ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                <input
                  type="checkbox"
                  checked={searchByName}
                  onChange={e => setSearchByName(e.target.checked)}
                  className="accent-amber-500 w-3 h-3 rounded"
                />
                Product Name
              </label>
              <label className={`flex items-center gap-1 cursor-pointer select-none text-[10px] font-semibold ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                <input
                  type="checkbox"
                  checked={searchByNo}
                  onChange={e => setSearchByNo(e.target.checked)}
                  className="accent-amber-500 w-3 h-3 rounded"
                />
                Product No
              </label>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {/* ── LIVE SYNC badge/toggle ── */}
            <div className="relative flex items-center">
              <button
                onClick={() => {
                  setLiveSyncEnabled(prev => !prev);
                }}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all border ${
                  liveSyncEnabled && liveSync.isConnected
                    ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-500 shadow-sm shadow-emerald-500/10'
                    : liveSyncEnabled
                    ? 'bg-amber-500/10 border-amber-500/40 text-amber-500 shadow-sm shadow-amber-500/10'
                    : isDark
                    ? 'bg-slate-800 border-slate-700 text-slate-400 hover:bg-slate-700'
                    : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-100 shadow-sm'
                }`}
                title={
                  liveSyncEnabled
                    ? liveSync.isConnected
                      ? `Live Sync active — Room: ${sessionCode} (${liveSync.peerCount} connected). Click to toggle.`
                      : 'Connecting to Live Sync…'
                    : 'Click to enable Live Sync'
                }
              >
                {liveSyncEnabled && liveSync.isConnected ? (
                  <span className="relative flex h-2 w-2 mr-0.5">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
                  </span>
                ) : liveSyncEnabled ? (
                  <Wifi className="w-3.5 h-3.5 animate-pulse" />
                ) : (
                  <WifiOff className="w-3.5 h-3.5" />
                )}
                LIVE {liveSyncEnabled && liveSync.isConnected ? `· ${liveSync.peerCount}` : ''}
              </button>

              {/* 3 Dots Menu Button */}
              <button
                onClick={() => setShowSessionCodeEditor(v => !v)}
                className={`ml-1 p-1.5 rounded-lg transition-colors ${
                  isDark ? 'text-slate-400 hover:text-white hover:bg-slate-700' : 'text-slate-500 hover:text-slate-900 hover:bg-slate-100'
                }`}
                title="Change Session Room"
              >
                <MoreVertical className="w-4 h-4" />
              </button>

              {showSessionCodeEditor && (
                <div className={`absolute right-0 top-full mt-2 z-20 p-3 rounded-xl border shadow-xl w-64 ${isDark ? 'bg-slate-800 border-slate-700' : 'bg-white border-slate-200'}`}>
                  <div className="flex justify-between items-center mb-1.5">
                    <h4 className={`text-xs font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>Custom Room</h4>
                    <button onClick={() => setShowSessionCodeEditor(false)} className={`p-0.5 rounded ${isDark ? 'text-slate-400 hover:bg-slate-700' : 'text-slate-500 hover:bg-slate-100'}`}>
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <p className={`text-[10px] mb-2.5 leading-relaxed ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                    Enter a room name to pair terminals together (Default: SHOP).
                  </p>
                  <div className="flex flex-col gap-2">
                    <input
                      type="text"
                      defaultValue={sessionCode}
                      id="customRoomInput"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          joinSessionCode((e.target as HTMLInputElement).value);
                          setShowSessionCodeEditor(false);
                        }
                      }}
                      placeholder="e.g. SHOP"
                      className={`w-full px-2.5 py-1.5 rounded-lg text-sm font-semibold uppercase focus:outline-none focus:ring-2 ${
                        isDark ? 'bg-slate-900 border border-slate-700 text-white focus:ring-amber-500/50' : 'bg-slate-50 border border-slate-200 text-slate-900 focus:ring-amber-500/50'
                      }`}
                    />
                    <button
                      onClick={() => {
                        const input = document.getElementById('customRoomInput') as HTMLInputElement;
                        if (input) joinSessionCode(input.value);
                        setShowSessionCodeEditor(false);
                      }}
                      className="w-full text-xs font-bold py-2 rounded-lg bg-emerald-500 text-white hover:bg-emerald-600 transition-colors shadow shadow-emerald-500/20"
                    >
                      Connect
                    </button>
                  </div>
                </div>
              )}
            </div>
            <button
              onClick={() => setSoundEnabled(!soundEnabled)}
              className={`p-1.5 rounded-lg transition-colors ${isDark ? 'hover:bg-slate-700' : 'hover:bg-slate-100'} ${soundEnabled ? 'text-emerald-500' : isDark ? 'text-slate-500' : 'text-slate-400'}`}
              title={soundEnabled ? t('quickCheckout.soundOn') : t('quickCheckout.soundOff')}
            >
              {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
            </button>
            <button
              onClick={() => setShowShortcutMap(true)}
              className={`p-1.5 rounded-lg transition-colors ${isDark ? 'hover:bg-slate-700' : 'hover:bg-slate-100'} ${showShortcutMap ? 'text-blue-500' : isDark ? 'text-slate-400' : 'text-slate-600'}`}
              title={t('quickCheckout.keyboardShortcuts')}
            >
              <Keyboard className="w-4 h-4" />
            </button>
            <button
              onClick={clearCart}
              disabled={items.length === 0}
              className={`p-1.5 rounded-lg transition-colors ${isDark ? 'hover:bg-slate-700 disabled:opacity-30' : 'hover:bg-slate-100 disabled:opacity-30'} text-red-500`}
              title={t('quickCheckout.clearCart')}
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      <div className="w-full px-6 py-3">
        <div className="flex gap-4 items-start">
          {/* ── LEFT + CENTRE: 12-col grid ── */}
          <div className="flex-1 min-w-0">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* Left Panel - Main checkout area */}
              <div className="lg:col-span-8 space-y-2">
                {/* Condensed Search Bar — Qty field removed */}
                <div className={`p-2.5 rounded-xl border ${isDark ? 'bg-slate-800/50 border-slate-700' : 'bg-slate-50 border-slate-200 shadow-sm'}`}>

                  <div className="flex gap-2 relative">
                    <div className="flex-1">
                      <div className="relative">
                        <div className="absolute left-3 top-1/2 -translate-y-1/2">
                          <Barcode className={`w-4 h-4 ${isDark ? 'text-slate-500' : 'text-slate-400'}`} />
                        </div>
                        <input
                          ref={searchInputRef}
                          type="text"
                          placeholder={t('quickCheckout.searchPlaceholder')}
                          value={productSearch}
                          onPaste={handlePaste}
                          onFocus={() => {
                            setIsCartFocused(false);
                            setSelectedCartIndex(-1);
                            setIsPaymentFocused(false);
                            setCurrentMode('search');
                          }}
                          onChange={(e) => {
                            e.stopPropagation();
                            (e.nativeEvent as Event).stopImmediatePropagation?.();
                            const val = e.target.value;
                            if (handleBarcodeScanDispatch(val)) return;
                            const parsed = parseScanInput(val);
                            if (parsed?.qty && parsed?.code) {
                              const match = inventoryItems.find(
                                (inv) => inv.barcode === parsed.code || inv.searchKey.toLowerCase() === parsed.code.toLowerCase()
                              );
                              if (match) {
                                const sinhalaName = match.nameSinhala || match.nameSi || match.name;
                                const fp: FlattenedProduct = {
                                  flatId: match.id,
                                  product: { nameAlt: sinhalaName, sku: match.searchKey, category: match.productCategory } as any,
                                  variant: undefined,
                                  displayName: match.name,
                                  displaySku: match.searchKey,
                                  displayBarcode: match.barcode,
                                  costPrice: match.cost,
                                  wholesalePrice: match.displayPrice,
                                  retailPrice: match.salesPrice,
                                  discountedPrice: undefined,
                                  hasDiscount: false,
                                  stock: match.storeQty,
                                  minStock: 0,
                                  isVariant: false,
                                  variantLabel: undefined,
                                } as FlattenedProduct;
                                addProductToCart(fp, parsed.qty);
                                setProductSearch('');
                                setSelectedProductIndex(-1);
                                return;
                              }
                              setProductSearch(parsed.code);
                              setSelectedProductIndex(-1);
                              return;
                            }
                            setProductSearch(val);
                            setSelectedProductIndex(-1);
                          }}
                          onKeyDown={(e) => {
                            // Let arrow keys, Enter, and Escape pass through to window-level handler
                            if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape'].includes(e.key)) {
                              e.stopPropagation();
                              (e.nativeEvent as Event).stopImmediatePropagation?.();
                            }
                          }}
                          onKeyUp={(e) => {
                            if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape'].includes(e.key)) {
                              e.stopPropagation();
                              (e.nativeEvent as Event).stopImmediatePropagation?.();
                            }
                          }}
                          className={`w-full pl-9 pr-8 py-2 text-sm border-2 rounded-lg focus:outline-none transition-all ${isDark
                              ? 'border-slate-600 bg-slate-700/50 text-white placeholder-slate-500 focus:border-amber-500'
                              : 'border-slate-200 bg-slate-50 text-slate-900 placeholder-slate-400 focus:border-amber-500'
                            }`}
                          autoComplete="off"
                        />
                        {productSearch && (
                          <button
                            onClick={() => {
                              setProductSearch('');
                              setSelectedProductIndex(-1);
                              searchInputRef.current?.focus();
                            }}
                            className={`absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded-full ${isDark ? 'hover:bg-slate-600 text-slate-400' : 'hover:bg-slate-200 text-slate-500'}`}
                          >
                            <X className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>

                    <button
                      onClick={() => setShowProductFormModal(true)}
                      className={`flex items-center gap-1 px-1.5 py-2 rounded-lg font-bold text-xs transition-all bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-white shadow shadow-amber-500/30`}
                    >
                      <Plus className="w-3 h-3" />
                      <span>AP</span>
                    </button>

                    {(filteredProducts.length > 0 || (productSearch && filteredProducts.length === 0)) && (
                      <div className={`absolute left-0 right-0 top-full z-50 mt-1 backdrop-blur-md border rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[65vh] ${isDark ? 'bg-slate-900/95 border-slate-800' : 'bg-white/95 border-slate-200 shadow-lg'
                        }`}>
                        {/* Header Bar with Result Count and Quick Sort Toggles */}
                        <div className={`px-3 py-1.5 border-b flex items-center justify-between gap-2 text-[10px] flex-shrink-0 ${
                          isDark ? 'bg-slate-900 border-slate-800 text-slate-400' : 'bg-slate-50 border-slate-200 text-slate-600'
                        }`}>
                          <div className="flex items-center gap-1.5 font-semibold">
                            <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${
                              isDark ? 'bg-slate-800 text-amber-400 border border-slate-700' : 'bg-white text-amber-600 border border-slate-200 shadow-xs'
                            }`}>
                              {filteredProducts.length}
                            </span>
                            <span>{filteredProducts.length === 1 ? 'item' : 'items'} found</span>
                          </div>

                          {/* Quick Sort Controls [ Dimension | Price | Name ] */}
                          <div className="flex items-center gap-1">
                            <span className="text-[9px] uppercase tracking-wider opacity-60 mr-0.5">Sort:</span>

                            {/* Dimension Sort Toggle */}
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (searchSortMode === 'dimension') {
                                  setSearchSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
                                } else {
                                  setSearchSortMode('dimension');
                                  setSearchSortOrder('asc');
                                }
                                searchInputRef.current?.focus();
                              }}
                              className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold transition-all border cursor-pointer ${
                                searchSortMode === 'dimension'
                                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-400 shadow-xs'
                                  : isDark
                                    ? 'bg-slate-800/80 border-slate-700 text-slate-400 hover:bg-slate-800 hover:text-slate-300'
                                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-100'
                              }`}
                              title="Sort naturally by Hardware Dimension"
                            >
                              <Ruler className="w-3 h-3 text-amber-400" />
                              <span>Dimension</span>
                              {searchSortMode === 'dimension' && (
                                <span className="text-[8px] font-mono ml-0.5">{searchSortOrder === 'asc' ? '↑' : '↓'}</span>
                              )}
                            </button>

                            {/* Price Sort Toggle */}
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (searchSortMode === 'price') {
                                  setSearchSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
                                } else {
                                  setSearchSortMode('price');
                                  setSearchSortOrder('asc');
                                }
                                searchInputRef.current?.focus();
                              }}
                              className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold transition-all border cursor-pointer ${
                                searchSortMode === 'price'
                                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-400 shadow-xs'
                                  : isDark
                                    ? 'bg-slate-800/80 border-slate-700 text-slate-400 hover:bg-slate-800 hover:text-slate-300'
                                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-100'
                              }`}
                              title="Sort by Price"
                            >
                              <Banknote className="w-3 h-3 text-emerald-400" />
                              <span>Price</span>
                              {searchSortMode === 'price' && (
                                <span className="text-[8px] font-mono ml-0.5">{searchSortOrder === 'asc' ? '↑' : '↓'}</span>
                              )}
                            </button>

                            {/* Name Sort Toggle */}
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (searchSortMode === 'alphabetical') {
                                  setSearchSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
                                } else {
                                  setSearchSortMode('alphabetical');
                                  setSearchSortOrder('asc');
                                }
                                searchInputRef.current?.focus();
                              }}
                              className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold transition-all border cursor-pointer ${
                                searchSortMode === 'alphabetical'
                                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-400 shadow-xs'
                                  : isDark
                                    ? 'bg-slate-800/80 border-slate-700 text-slate-400 hover:bg-slate-800 hover:text-slate-300'
                                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-100'
                              }`}
                              title="Sort Alphabetically"
                            >
                              <ArrowDownAZ className="w-3 h-3 text-blue-400" />
                              <span>Name</span>
                              {searchSortMode === 'alphabetical' && (
                                <span className="text-[8px] font-mono ml-0.5">{searchSortOrder === 'asc' ? '↑' : '↓'}</span>
                              )}
                            </button>
                          </div>
                        </div>

                        {filteredProducts.length > 0 ? (
                          <div className="p-1 overflow-y-auto max-h-[calc(65vh-36px)] custom-scrollbar">
                            {filteredProducts.map((flatProduct, index) => (
                              <div
                                key={flatProduct.flatId}
                                ref={(el) => {
                                  if (el) productItemRefs.current.set(index, el);
                                  else productItemRefs.current.delete(index);
                                }}
                                role="button"
                                tabIndex={0}
                                onClick={() => {
                                  if (flatProduct.stock > 0) {
                                    addOneToCart(flatProduct);
                                    playBeep('add');
                                    toast.success(`${flatProduct.displayName} ${t('quickCheckout.addedToCart')}`, { autoClose: 1500 });
                                  } else {
                                    playBeep('error');
                                    toast.error(t('quickCheckout.insufficientStock'));
                                  }
                                }}
                                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } }}
                                className={`w-full flex items-center gap-2 p-2 text-left transition-colors border-b last:border-b-0 rounded-lg cursor-pointer outline-none focus:ring-2 focus:ring-amber-500/50 ${index === activeMainSearchIndex
                                    ? isDark ? 'bg-slate-800 border-l-4 border-amber-500 shadow-xl' : 'bg-amber-100 border-l-4 border-amber-500 shadow'
                                    : index === selectedProductIndex
                                      ? isDark ? 'bg-amber-500/20 border-amber-500/30' : 'bg-amber-50 border-amber-200'
                                      : isDark ? 'hover:bg-slate-700/50 border-slate-700' : 'hover:bg-white border-slate-200'
                                  }`}
                              >
                                <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${isDark ? 'bg-slate-700' : 'bg-white'}`}>
                                  <Package className={`w-4 h-4 ${isDark ? 'text-slate-400' : 'text-slate-500'}`} />
                                </div>
                                <div className="flex items-center gap-2 flex-1 min-w-0">
                                  <span className="inline-flex min-w-[2.75rem] items-center justify-center rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-1 text-sm font-bold text-emerald-400">
                                    {flatProduct.stock}
                                  </span>
                                  <div className="min-w-0 flex-1">
                                    <ProductNameTooltip name={flatProduct.displayName} nameSi={(flatProduct.product as any)?.nameAlt}>
                                      <p className={`truncate text-xs font-semibold ${isDark ? 'text-white' : 'text-slate-900'}`}>
                                        {isSinhala ? (flatProduct.product.nameAlt || flatProduct.displayName) : flatProduct.displayName}
                                      </p>
                                    </ProductNameTooltip>
                                    <div className="mt-0.5 flex items-center gap-1.5">
                                      <span className={`text-[9px] ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                        {flatProduct.displaySku}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                                <div className="text-right">
                                  <p className={`text-xs font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>
                                    Rs. {flatProduct.retailPrice.toLocaleString()}
                                  </p>
                                </div>
                                {/* ── INLINE QUANTITY CONTROLS (native, no auto-close) ── */}
                                <div className={`flex items-center gap-0.5 p-0.5 rounded-lg flex-shrink-0 ${isDark ? 'bg-slate-800/80' : 'bg-slate-100'}`}>
                                  <button
                                    type="button"
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      e.preventDefault();
                                      const currentQty = getItemCartQuantity(items, flatProduct.flatId);
                                      if (currentQty > 0) {
                                        const cartItem = items.find(i => i.productId === flatProduct.flatId);
                                        if (cartItem) {
                                          const newQty = decrementQuantity(cartItem.quantity, 0.01);
                                          if (newQty <= 0) {
                                            removeItem(cartItem.id);
                                          } else {
                                            updateItemQuantity(cartItem.id, newQty);
                                          }
                                        }
                                      }
                                    }}
                                    className={`w-5 h-5 rounded flex items-center justify-center text-[9px] font-bold transition-all ${getItemCartQuantity(items, flatProduct.flatId) > 0
                                        ? isDark ? 'bg-slate-700 hover:bg-slate-600 text-white' : 'bg-white hover:bg-slate-200 text-slate-700 shadow-sm'
                                        : isDark ? 'text-slate-600 cursor-default' : 'text-slate-300 cursor-default'
                                      }`}
                                    disabled={getItemCartQuantity(items, flatProduct.flatId) <= 0}
                                  >
                                    <Minus className="w-2.5 h-2.5" />
                                  </button>
                                  <span className={`w-5 text-center font-bold text-[10px] tabular-nums ${getItemCartQuantity(items, flatProduct.flatId) > 0
                                      ? 'text-amber-500'
                                      : isDark ? 'text-slate-500' : 'text-slate-400'
                                    }`}>
                                    {getItemCartQuantity(items, flatProduct.flatId)}
                                  </span>
                                  <button
                                    type="button"
                                    onMouseDown={(e) => {
                                      // Focus එක Search input එකෙන් අහිමි වීම වළක්වයි
                                      e.preventDefault();
                                    }}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      e.preventDefault();

                                      const masterProduct = inventoryItems.find((inv) => inv.id === flatProduct.flatId);
                                      const ourPriceVal = Number(masterProduct?.salesPrice ?? flatProduct.retailPrice ?? 0);
                                      const displayPriceVal = Number(masterProduct?.displayPrice ?? flatProduct.wholesalePrice ?? 0);
                                      const costVal = Number(masterProduct?.cost ?? flatProduct.costPrice ?? 0);
                                      const lastPriceVal = Number(masterProduct?.lastPrice ?? 0);
                                      const storeQtyVal = Number(masterProduct?.storeQty ?? flatProduct.stock ?? 0);

                                      const existingItem = items.find((i) => i.productId === flatProduct.flatId);
                                      if (existingItem) {
                                        if (existingItem.quantity + 1 > storeQtyVal) {
                                          playBeep('error');
                                          toast.error(`${t('quickCheckout.insufficientStock')}: ${storeQtyVal} ${t('invoice.available')}`);
                                          return;
                                        }
                                        setItems(
                                          items.map((i) =>
                                            i.productId === flatProduct.flatId
                                              ? { ...i, quantity: i.quantity + 1, total: (i.quantity + 1) * ourPriceVal }
                                              : i
                                          )
                                        );
                                      } else {
                                        if (1 > storeQtyVal) {
                                          playBeep('error');
                                          toast.error(`${t('quickCheckout.insufficientStock')}: ${storeQtyVal} ${t('invoice.available')}`);
                                          return;
                                        }
                                        const newItem: QuickInvoiceItem = {
                                          id: `item-${Date.now()}`,
                                          productId: flatProduct.flatId,
                                          productName: flatProduct.displayName,
                                          productNameSi: flatProduct.product.nameAlt || flatProduct.displayName,
                                          variantId: flatProduct.variant?.id,
                                          size: flatProduct.variant?.size,
                                          quantity: 1,
                                          unitPrice: ourPriceVal,
                                          originalPrice: displayPriceVal,
                                          total: ourPriceVal,
                                          cost: costVal,
                                          lastPrice: lastPriceVal,
                                          salesPrice: ourPriceVal,
                                          displayPrice: displayPriceVal,
                                          ourPrice: ourPriceVal,
                                          storeQty: storeQtyVal,
                                        };
                                        setItems((prev) => [...prev, newItem]);
                                      }
                                      playBeep('add');
                                    }}
                                    className={`w-5 h-5 rounded flex items-center justify-center text-[9px] font-bold transition-all ${isDark
                                        ? 'bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-400'
                                        : 'bg-emerald-100 hover:bg-emerald-200 text-emerald-700'
                                      }`}
                                  >
                                    <Plus className="w-2.5 h-2.5" />
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="p-4 text-center">
                            <Package className={`w-8 h-8 mx-auto mb-1 ${isDark ? 'text-slate-600' : 'text-slate-400'}`} />
                            <p className={`text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                              {t('quickCheckout.noProductsFound')}
                            </p>
                          </div>
                        )}
                      </div>
                    )}
                    {/* ── REMOVED: Condensed Quantity Input ── */}
                  </div>
                </div>

                {/* Compact Cart Items — Refactored Component */}
                <QuickCheckoutCartTable
                  items={items}
                  isDark={isDark}
                  isSinhala={isSinhala}
                  isCartFocused={isCartFocused}
                  selectedCartIndex={selectedCartIndex}
                  isQuickAddMode={isQuickAddMode}
                  setIsQuickAddMode={setIsQuickAddMode}
                  setIsCartFocused={setIsCartFocused}
                  setSelectedCartIndex={setSelectedCartIndex}
                  setCurrentMode={setCurrentMode}
                  removeItem={removeItem}
                  updateItemQuantity={updateItemQuantity}
                  commitCartItemPrice={commitCartItemPrice}
                  cartListRef={cartListRef}
                  cartItemsContainerRef={cartItemsContainerRef}
                  cartItemRefs={cartItemRefs}
                  getGridTemplateColumns={getGridTemplateColumns}
                  getResizeHandlerProps={getResizeHandlerProps}
                  editingCell={editingCell}
                  setEditingCell={setEditingCell}
                  inlineEditStr={inlineEditStr}
                  setInlineEditStr={setInlineEditStr}
                  inlineEditInputRef={inlineEditInputRef}
                  parseQuantityInput={parseQuantityInput}
                  toTwoDecimals={toTwoDecimals}
                  quickAddNameRef={quickAddNameRef}
                  quickAddPriceRef={quickAddPriceRef}
                  quickAddDisplayPriceRef={quickAddDisplayPriceRef}
                  quickAddQtyRef={quickAddQtyRef}
                  quickAddName={quickAddName}
                  setQuickAddName={setQuickAddName}
                  quickAddPriceStr={quickAddPriceStr}
                  setQuickAddPriceStr={setQuickAddPriceStr}
                  quickAddDisplayPriceStr={quickAddDisplayPriceStr}
                  setQuickAddDisplayPriceStr={setQuickAddDisplayPriceStr}
                  quickAddQtyStr={quickAddQtyStr}
                  setQuickAddQtyStr={setQuickAddQtyStr}
                  quickAddFocusField={quickAddFocusField}
                  setQuickAddFocusField={setQuickAddFocusField}
                  addQuickAddItem={addQuickAddItem}
                  playBeep={playBeep}
                  formatCartPrice={formatCartPrice}
                />

                {/* ── Quick Categories (live from DB, maximized image tile layout with compact padding & subtle theme-adaptive bottom text shadow) ── */}
                <div className="rounded-2xl border bg-white/50 dark:bg-slate-900/40 border-slate-200/80 dark:border-slate-800/80 p-3 shadow-xs">
                  <div>
                    <div className="flex justify-between items-center mb-2.5 border-b border-slate-200/80 dark:border-slate-800/80 pb-2.5">
                      <div className="flex items-center gap-2">
                        <div className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></div>
                        <h3 className="text-xs font-bold tracking-wide uppercase text-slate-800 dark:text-slate-200">
                          {t('quickCheckout.quickCategories')}
                        </h3>
                        <span className="text-[9px] font-mono px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 border border-slate-200/60 dark:border-slate-700/60 font-semibold">
                          {quickCheckoutCategories.length}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => setShowDisplaySettings(true)}
                        className="px-2.5 py-1 rounded-lg text-[9px] font-bold transition-all duration-200 flex items-center gap-1 bg-slate-100 border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-200 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800"
                      >
                        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                          <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                        </svg>
                        Settings
                      </button>
                    </div>
                  </div>

                  <div>
                    <div className="max-h-[290px] md:max-h-[310px] overflow-y-auto pr-1 scrollbar-thin scrollbar-thumb-slate-700 scrollbar-track-transparent">
                      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-2.5">
                        {isCategoriesLoading && quickCheckoutCategories.length === 0 ? (
                          Array.from({ length: 10 }).map((_, idx) => (
                            <div
                              key={`cat-skel-${idx}`}
                              className={`w-full aspect-square rounded-2xl border animate-pulse flex flex-col justify-end p-2.5 ${
                                isDark ? 'bg-slate-800/50 border-slate-700/50' : 'bg-slate-100 border-slate-200'
                              }`}
                            >
                              <div className={`h-3 w-3/4 rounded-full ${isDark ? 'bg-slate-700' : 'bg-slate-300'}`} />
                            </div>
                          ))
                        ) : quickCheckoutCategories.map((cat) => {
                          const categoryProducts = categoryProductMap.get(cat.name) || [];
                          const isSelected = activeCategoryPopover === cat.name;
                          const displayName = getCategoryDisplayName(cat, cat.name);
                          const hasImage = Boolean(cat.imageUrl && !failedCategoryImages.has(cat.id));

                          return (
                            <button
                              key={cat.id}
                              type="button"
                              onClick={() => {
                                if (categoryProducts.length > 0) {
                                  const rect = (document.querySelector(`[data-cat-id="${cat.id}"]`) as HTMLElement)?.getBoundingClientRect();
                                  if (rect) {
                                    setCategoryPopoverAnchor(rect);
                                    const initialY = Math.max(20, Math.min(rect.top - 240, window.innerHeight - 560));
                                    setPopoverPos(clampPopoverPosition(rect.left, initialY));
                                  }
                                  setActiveCategoryPopover(cat.name);
                                  setCategoryPopoverFilter('');
                                  setTimeout(() => categoryPopoverInputRef.current?.focus(), 100);
                                } else {
                                  toast.info(`${displayName} - ${t('quickCheckout.noProductsFound')}`);
                                }
                              }}
                              onMouseEnter={(e) => showHoverPreview(e, { category: cat, productCount: categoryProducts.length })}
                              onMouseLeave={hideHoverPreview}
                              data-cat-id={cat.id}
                              className={`relative overflow-hidden rounded-2xl w-full aspect-square border transition-all duration-150 group cursor-pointer text-left flex flex-col justify-between p-0 ${
                                isSelected
                                  ? 'ring-2 ring-emerald-500 border-transparent shadow-md scale-[1.02] transition-transform bg-white dark:bg-slate-900'
                                  : isDark
                                  ? 'border-slate-800/80 hover:border-emerald-500/80 bg-slate-900 shadow-md'
                                  : 'border-slate-200/90 hover:border-emerald-500/80 bg-slate-50/50 hover:bg-white shadow-xs'
                              }`}
                            >
                              {/* ── Split Card Pattern: Upper Image Canvas + Dedicated Theme-Adaptive Bottom Text Strip ──
                                  Guarantees 100% text contrast and readability across any uploaded category image (dark, light, busy, or transparent) */}
                              {/* Upper Area: Category Image / Icon Container */}
                              <div className="relative flex-1 w-full min-h-0 overflow-hidden bg-slate-100/80 dark:bg-slate-800/40 flex items-center justify-center">
                                {hasImage ? (
                                  <img
                                    src={resolveImageUrl(cat.imageUrl)}
                                    alt={displayName}
                                    referrerPolicy="no-referrer"
                                    loading="lazy"
                                    className="object-contain w-full h-full rounded-t-xl group-hover:scale-105 transition-transform duration-300 pointer-events-none p-1"
                                    onError={(e) => {
                                      // Automatic fallback to alternative Google CDN if thumbnail fails
                                      const target = e.currentTarget;
                                      const fileId = extractGoogleDriveFileId(cat.imageUrl || target.src);
                                      if (fileId && !target.dataset.fallbackTried) {
                                        target.dataset.fallbackTried = "true";
                                        target.src = `https://lh3.googleusercontent.com/d/${fileId}=w1000`;
                                      } else {
                                        setFailedCategoryImages((prev) => new Set(prev).add(cat.id));
                                      }
                                    }}
                                  />
                                ) : (
                                  <div className="text-emerald-600 bg-emerald-50 border border-emerald-100 dark:text-emerald-400 dark:bg-emerald-950/40 dark:border-emerald-800/50 p-2.5 rounded-xl shadow-2xs group-hover:scale-110 transition-transform duration-200">
                                    <Package className="w-5 h-5" />
                                  </div>
                                )}

                                {/* Top-Right Floating Product Count Badge */}
                                {categoryProducts.length > 0 && (
                                  <div className={`absolute top-1.5 right-1.5 z-10 px-1.5 py-0.5 rounded-full text-[9px] font-mono flex items-center gap-0.5 shadow-xs transition-colors duration-150 ${
                                    hasImage
                                      ? 'bg-black/60 backdrop-blur-md border border-white/10 text-zinc-300'
                                      : 'bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-300/60 dark:border-slate-700/60 font-semibold'
                                  }`}>
                                    <span>{categoryProducts.length}</span>
                                  </div>
                                )}

                                {/* Top-Left Selected Active Glow Indicator */}
                                {isSelected && (
                                  <div className="absolute top-1.5 left-1.5 z-10 w-2 h-2 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)] animate-pulse" />
                                )}
                              </div>

                              {/* Lower Area: Dedicated Bottom Text Strip */}
                              <div className="w-full px-1 shrink-0 bg-slate-100/95 text-slate-900 border-t border-slate-200/80 dark:bg-slate-900/95 dark:text-slate-100 dark:border-t dark:border-slate-800 transition-colors duration-150 flex items-center justify-center">
                                <span
                                  className={`truncate text-center block w-full transition-colors duration-150 ${
                                    isSinhala ? 'text-[11px] font-semibold' : 'text-xs font-bold'
                                  }`}
                                  title={displayName}
                                >
                                  {displayName}
                                </span>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>

                {/* ── Display Settings Modal ── */}
                {showDisplaySettings && (
                  <DisplaySettingsModal
                    isOpen={showDisplaySettings}
                    onClose={() => setShowDisplaySettings(false)}
                  />
                )}

                {/* ── CATEGORY PRODUCT POPOVER (Updated: uses triple-checkbox search + strip spaces) ── */}
                {activeCategoryPopover && categoryPopoverAnchor && (
                  <>
                    <div
                    ref={categoryPopoverRef}
  className={`fixed z-[201] rounded-xl border shadow-2xl overflow-hidden w-[600px] max-w-[calc(100vw-32px)] flex flex-col ${
    isDark ? 'border-slate-800 bg-slate-900' : 'border-slate-200 bg-white'
  } ${isDraggingPopover ? 'select-none' : ''}`}
  style={(() => {
    // Free-floating, draggable position — always clamped to stay fully inside the viewport
    const pos = popoverPos ?? clampPopoverPosition(
      categoryPopoverAnchor ? categoryPopoverAnchor.left : 16,
      categoryPopoverAnchor
        ? Math.max(20, Math.min(categoryPopoverAnchor.top - 240, window.innerHeight - 560))
        : 16
    );
    return {
      top: pos.y,
      left: pos.x,
      height: 'auto',
      maxHeight: 'calc(100vh - 48px)',
      display: 'flex',
      flexDirection: 'column' as const,
    };
  })()}
                    >
                      {(() => {
                        // ── Category popover search uses the QUADRUPLE CHECKBOX filter, same as main search ──
                        const catProducts = inventoryItems
                          .filter(inv => inv.productCategory === activeCategoryPopover)
                          .filter(item => {
                            if (!categoryPopoverFilter.trim()) return true;
                            const q = categoryPopoverFilter.toLowerCase().trim();

                            // 🚨 BARCODE STRICT PREFIX RULE (category popover): must startWith(q), NEVER includes(q)
                            const matchesBarcode = searchBarcode && item.barcode?.toLowerCase().startsWith(q);
                            const matchesSearchKey = searchByKey && item.searchKey?.toLowerCase().includes(q);
                            const matchesName = searchByName && (
                              item.name?.toLowerCase().includes(q) ||
                              item.nameSinhala?.toLowerCase().includes(q) ||
                              item.nameSi?.toLowerCase().includes(q)
                            );
                            const matchesNo = searchByNo && item.no?.toString().toLowerCase().includes(q);

                            // Fallback: If no checkbox is explicitly checked, search across all fields by default
                            const hasAnyScope = searchBarcode || searchByKey || searchByName || searchByNo;
                            if (!hasAnyScope) {
                              return (
                                item.name?.toLowerCase().includes(q) ||
                                item.no?.toString().toLowerCase().includes(q) ||
                                item.searchKey?.toLowerCase().includes(q) ||
                                item.barcode?.toLowerCase().startsWith(q)
                              );
                            }

                            return matchesBarcode || matchesSearchKey || matchesName || matchesNo;
                          });

                        const sortedCategoryProducts = [...catProducts];
                        if (categorySortMode === 'dim_asc') {
                          sortedCategoryProducts.sort((a, b) => naturalDimensionComparator(a, b, (item) => item.name));
                        } else if (categorySortMode === 'dim_desc') {
                          sortedCategoryProducts.sort((a, b) => -naturalDimensionComparator(a, b, (item) => item.name));
                        } else if (categorySortMode === 'price_asc') {
                          sortedCategoryProducts.sort((a, b) => {
                            const priceA = Number(a.salesPrice || 0);
                            const priceB = Number(b.salesPrice || 0);
                            return priceA - priceB;
                          });
                        } else if (categorySortMode === 'price_desc') {
                          sortedCategoryProducts.sort((a, b) => {
                            const priceA = Number(a.salesPrice || 0);
                            const priceB = Number(b.salesPrice || 0);
                            return priceB - priceA;
                          });
                        } else if (categorySortMode === 'alpha_asc') {
                          sortedCategoryProducts.sort((a, b) => {
                            const nameA = a.name || '';
                            const nameB = b.name || '';
                            return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
                          });
                        } else if (categorySortMode === 'alpha_desc') {
                          sortedCategoryProducts.sort((a, b) => {
                            const nameA = a.name || '';
                            const nameB = b.name || '';
                            return nameB.localeCompare(nameA, undefined, { numeric: true, sensitivity: 'base' });
                          });
                        }
                        const filteredCategoryProducts = sortedCategoryProducts;

                        return (
                          <div className={`${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'} border relative flex flex-col min-w-0 w-full max-w-full overflow-x-hidden min-h-0`}>
                            <>
                              <div
                                onMouseDown={handlePopoverDragStart}
                                className={`flex items-center justify-between gap-1.5 px-3 py-2 border-b select-none touch-none ${isDraggingPopover ? 'cursor-grabbing' : 'cursor-grab'} ${isDark ? 'border-slate-800' : 'border-slate-200'}`}
                                title="Drag to move"
                              >
                                <div className="flex items-center gap-2 min-w-0 flex-shrink-0">
                                  <GripVertical className={`w-3.5 h-3.5 flex-shrink-0 ${isDark ? 'text-slate-600' : 'text-slate-400'}`} />
                                  <div className={`w-6 h-6 rounded-lg bg-gradient-to-br from-cyan-500 to-blue-600 flex items-center justify-center flex-shrink-0`}>
                                    <Package className="w-3 h-3 text-white" />
                                  </div>
                                  <span className={`text-xs font-bold uppercase tracking-wide truncate ${isDark ? 'text-white' : 'text-slate-900'}`}>
                                    {getCategoryDisplayName(activeCategoryEntity, activeCategoryPopover || '')}
                                  </span>
                                  <span className={`text-[9px] font-mono flex-shrink-0 ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    {filteredCategoryProducts.length}
                                  </span>
                                </div>

                                {/* Compact Bidirectional Sort Toggle Controls in Header */}
                                <div className="flex items-center gap-1 flex-wrap justify-end flex-1 ml-1" onMouseDown={(e) => e.stopPropagation()}>
                                  {/* 1. Dimension Toggle (1/2"→6" <-> 6"→1/2") */}
                                  <button
                                    type="button"
                                    onClick={() => setCategorySortMode((prev) => (prev === 'dim_asc' ? 'dim_desc' : 'dim_asc'))}
                                    className={`flex items-center gap-1 h-6 px-1.5 rounded-md text-[10px] font-bold transition-all border cursor-pointer ${
                                      categorySortMode.startsWith('dim')
                                        ? 'bg-amber-500/20 text-amber-300 border-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.25)]'
                                        : isDark
                                          ? 'bg-slate-800/80 border-slate-700/60 text-slate-300 hover:border-amber-500/50 hover:text-white'
                                          : 'bg-slate-100 border-slate-300 text-slate-700 hover:border-amber-500/50 hover:bg-slate-200'
                                    }`}
                                    title={categorySortMode === 'dim_asc' ? 'ප්‍රමාණය: 1/2"→6" (ක්ලික් කර පෙරළන්න / Click to Flip)' : 'ප්‍රමාණය: 6"→1/2" (ක්ලික් කර පෙරළන්න / Click to Flip)'}
                                  >
                                    <Ruler className={`w-3.5 h-3.5 text-amber-400 transition-transform ${categorySortMode === 'dim_desc' ? 'rotate-180' : ''}`} />
                                    <span>ප්‍රමාණය</span>
                                    {categorySortMode.startsWith('dim') && (
                                      categorySortMode === 'dim_asc' ? (
                                        <ArrowUp className="w-2.5 h-2.5 text-amber-400 animate-in fade-in" />
                                      ) : (
                                        <ArrowDown className="w-2.5 h-2.5 text-amber-400 animate-in fade-in" />
                                      )
                                    )}
                                  </button>

                                  {/* 2. Price Toggle (Low->High <-> High->Low) */}
                                  <button
                                    type="button"
                                    onClick={() => setCategorySortMode((prev) => (prev === 'price_asc' ? 'price_desc' : 'price_asc'))}
                                    className={`flex items-center gap-1 h-6 px-1.5 rounded-md text-[10px] font-bold transition-all border cursor-pointer ${
                                      categorySortMode.startsWith('price')
                                        ? 'bg-amber-500/20 text-amber-300 border-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.25)]'
                                        : isDark
                                          ? 'bg-slate-800/80 border-slate-700/60 text-slate-300 hover:border-amber-500/50 hover:text-white'
                                          : 'bg-slate-100 border-slate-300 text-slate-700 hover:border-amber-500/50 hover:bg-slate-200'
                                    }`}
                                    title={categorySortMode === 'price_asc' ? 'මිල: අඩු→වැඩි (ක්ලික් කර පෙරළන්න / Click to Flip)' : 'මිල: වැඩි→අඩු (ක්ලික් කර පෙරළන්න / Click to Flip)'}
                                  >
                                    <DollarSign className="w-3.5 h-3.5 text-emerald-400" />
                                    <span>මිල</span>
                                    {categorySortMode.startsWith('price') && (
                                      categorySortMode === 'price_asc' ? (
                                        <ArrowUp className="w-2.5 h-2.5 text-emerald-400 animate-in fade-in" />
                                      ) : (
                                        <ArrowDown className="w-2.5 h-2.5 text-emerald-400 animate-in fade-in" />
                                      )
                                    )}
                                  </button>

                                  {/* 3. Alphabetical Name Toggle (A->Z <-> Z->A) */}
                                  <button
                                    type="button"
                                    onClick={() => setCategorySortMode((prev) => (prev === 'alpha_asc' ? 'alpha_desc' : 'alpha_asc'))}
                                    className={`flex items-center gap-1 h-6 px-1.5 rounded-md text-[10px] font-bold transition-all border cursor-pointer ${
                                      categorySortMode.startsWith('alpha')
                                        ? 'bg-amber-500/20 text-amber-300 border-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.25)]'
                                        : isDark
                                          ? 'bg-slate-800/80 border-slate-700/60 text-slate-300 hover:border-amber-500/50 hover:text-white'
                                          : 'bg-slate-100 border-slate-300 text-slate-700 hover:border-amber-500/50 hover:bg-slate-200'
                                    }`}
                                    title={categorySortMode === 'alpha_asc' ? 'නම: A→Z (ක්ලික් කර පෙරළන්න / Click to Flip)' : 'නම: Z→A (ක්ලික් කර පෙරළන්න / Click to Flip)'}
                                  >
                                    <ArrowDownAZ className="w-3.5 h-3.5 text-blue-400" />
                                    <span>නම</span>
                                    {categorySortMode.startsWith('alpha') && (
                                      categorySortMode === 'alpha_asc' ? (
                                        <ArrowUp className="w-2.5 h-2.5 text-blue-400 animate-in fade-in" />
                                      ) : (
                                        <ArrowDown className="w-2.5 h-2.5 text-blue-400 animate-in fade-in" />
                                      )
                                    )}
                                  </button>
                                </div>

                                <button
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onClick={() => { setActiveCategoryPopover(null); setActiveCategoryItemIndex(0); }}
                                  className={`p-1 rounded transition-colors flex-shrink-0 ${isDark ? 'hover:bg-slate-800 text-slate-400 hover:text-white' : 'hover:bg-slate-100 text-slate-500'}`}
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>

                              {/* Search bar (clean and full width, no secondary sort bar) */}
                              <div className={`px-3 py-2 border-b ${isDark ? 'border-slate-800/50' : 'border-slate-100'}`}>
                                <div className="relative">
                                  <Search className={`absolute left-3 top-1/2 -translate-y-1/2 w-3 h-3 ${isDark ? 'text-slate-500' : 'text-slate-400'}`} />
                                  <input
                                    ref={categoryPopoverInputRef}
                                    type="text"
                                    value={categoryPopoverFilter}
                                    onChange={(e) => {
                                      e.stopPropagation();
                                      setCategoryPopoverFilter(e.target.value);
                                      setActiveCategoryItemIndex(0);
                                    }}
                                    onClick={(e) => e.stopPropagation()}
                                    placeholder={`Filter ${activeCategoryPopover} items...`}
                                    onKeyDown={(e) => {
                                      if (filteredCategoryProducts.length === 0) return;

                                      if (e.key === 'ArrowDown') {
                                        e.preventDefault();
                                        setActiveCategoryItemIndex((prev) =>
                                          prev < filteredCategoryProducts.length - 1 ? prev + 1 : prev
                                        );
                                      } else if (e.key === 'ArrowUp') {
                                        e.preventDefault();
                                        setActiveCategoryItemIndex((prev) => (prev > 0 ? prev - 1 : 0));
                                      } else if (e.key === 'ArrowRight') {
                                        e.preventDefault();
                                        const targetedItem = filteredCategoryProducts[activeCategoryItemIndex];
                                        if (targetedItem) {
                                          const cartItem = items.find(i => i.productId === targetedItem.id);
                                          if (cartItem) {
                                            const currentQty = cartItem.quantity;
                                            let newQty: number;
                                            if (currentQty >= 1.0) {
                                              newQty = currentQty + 1.0;
                                            } else {
                                              newQty = currentQty + 0.1;
                                            }
                                            const roundedNewQty = parseFloat(newQty.toFixed(1));
                                            updateItemQuantity(cartItem.id, roundedNewQty);
                                          } else {
                                            const sinhalaName = targetedItem.nameSinhala || targetedItem.nameSi || targetedItem.name;
                                            const fp: FlattenedProduct = {
                                              flatId: targetedItem.id,
                                              product: { nameAlt: sinhalaName, sku: targetedItem.searchKey, category: activeCategoryPopover } as any,
                                              displayName: targetedItem.name,
                                              displaySku: targetedItem.searchKey,
                                              retailPrice: Number(targetedItem.salesPrice),
                                              wholesalePrice: Number(targetedItem.displayPrice),
                                              costPrice: Number(targetedItem.cost),
                                              stock: Number(targetedItem.storeQty),
                                              hasDiscount: false,
                                            } as FlattenedProduct;
                                            addOneToCart(fp);
                                          }
                                        }
                                        setTimeout(() => categoryPopoverInputRef.current?.focus(), 10);
                                      } else if (e.key === 'ArrowLeft') {
                                        e.preventDefault();
                                        const targetedItem = filteredCategoryProducts[activeCategoryItemIndex];
                                        if (targetedItem) {
                                          const cartItem = items.find(i => i.productId === targetedItem.id);
                                          if (cartItem) {
                                            const currentQty = cartItem.quantity;
                                            let newQty: number;
                                            if (currentQty > 1.0) {
                                              newQty = currentQty - 1.0;
                                            } else {
                                              newQty = Math.max(0.1, currentQty - 0.1);
                                            }
                                            const roundedNewQty = parseFloat(newQty.toFixed(1));
                                            updateItemQuantity(cartItem.id, roundedNewQty);
                                          }
                                        }
                                        setTimeout(() => categoryPopoverInputRef.current?.focus(), 10);
                                      } else if (e.key === 'Enter') {
                                        e.preventDefault();
                                        const targetedProduct = filteredCategoryProducts[activeCategoryItemIndex];
                                        if (targetedProduct) {
                                          const sinhalaName = targetedProduct.nameSinhala || targetedProduct.nameSi || targetedProduct.name;
                                          const fp: FlattenedProduct = {
                                            flatId: targetedProduct.id,
                                            product: { nameAlt: sinhalaName, sku: targetedProduct.searchKey, category: activeCategoryPopover } as any,
                                            displayName: targetedProduct.name,
                                            displaySku: targetedProduct.searchKey,
                                            retailPrice: Number(targetedProduct.salesPrice),
                                            wholesalePrice: Number(targetedProduct.displayPrice),
                                            costPrice: Number(targetedProduct.cost),
                                            stock: Number(targetedProduct.storeQty),
                                            hasDiscount: false,
                                          } as FlattenedProduct;

                                          if (targetedProduct.storeQty > 0) {
                                            addOneToCart(fp);
                                            playBeep('add');
                                            const enterQtyName = isSinhala
                                              ? (targetedProduct.nameSinhala || targetedProduct.nameSi || targetedProduct.name)
                                              : targetedProduct.name;
                                            toast.success(`${enterQtyName} ${t('quickCheckout.addedToCart')}`, { autoClose: 1500 });
                                          } else {
                                            playBeep('error');
                                            toast.error(t('quickCheckout.insufficientStock'));
                                          }
                                        }
                                      } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        setActiveCategoryPopover(null);
                                        setActiveCategoryItemIndex(0);
                                        setCategoryPopoverFilter('');
                                        searchInputRef.current?.focus();
                                      }
                                    }}
                                    className={`w-full border focus:border-amber-500/50 rounded-xl p-2.5 pl-9 text-xs font-bold focus:outline-none mb-0 ${isDark
                                        ? 'bg-slate-800 border-slate-700 text-white placeholder-slate-500'
                                        : 'bg-white border-slate-200 text-slate-900 placeholder-slate-400'
                                      }`}
                                  />
                                </div>
                              </div>

                              <div
                                ref={categoryListContainerRef}
  className="overflow-y-auto overflow-x-hidden custom-scrollbar flex-1 min-h-0 w-full" 
  style={{ maxHeight: 'min(520px, calc(100vh - 180px))' }}
                              >
                                {filteredCategoryProducts.length > 0 ? (
                                  <div className="flex flex-col gap-0.5 pt-2 px-1 pb-1">
                                    {filteredCategoryProducts.map((item, idx) => {
                                      const isFocusedRow = idx === activeCategoryItemIndex;
                                      return (
                                        <div
                                          key={item.id}
                                          ref={(el) => {
                                            if (isFocusedRow) {
                                              activeCategoryItemRef.current = el;
                                            }
                                          }}
                                          data-cat-index={idx}
                                          onClick={() => {
                                            // ── DIRECT add to cart with qty 1 ──
                                            if (item.storeQty > 0) {
                                              const sinhalaName = item.nameSinhala || item.nameSi || item.name;
                                              const fp: FlattenedProduct = {
                                                flatId: item.id,
                                                product: { nameAlt: sinhalaName, sku: item.searchKey, category: activeCategoryPopover } as any,
                                                displayName: item.name,
                                                displaySku: item.searchKey,
                                                retailPrice: Number(item.salesPrice),
                                                wholesalePrice: Number(item.displayPrice),
                                                costPrice: Number(item.cost),
                                                stock: Number(item.storeQty),
                                                hasDiscount: false,
                                              } as FlattenedProduct;
                                              // NOTE: Menu stays open for consecutive adds — only X or Escape closes it.
                                              addOneToCart(fp);
                                              playBeep('add');
                                              const clickEnterQtyName = isSinhala
                                                ? (item.nameSinhala || item.nameSi || item.name)
                                                : item.name;
                                              toast.success(`${clickEnterQtyName} ${t('quickCheckout.addedToCart')}`, { autoClose: 1500 });
                                            } else {
                                              playBeep('error');
                                              toast.error(t('quickCheckout.insufficientStock'));
                                            }
                                          }}
                                          className={`p-2.5 rounded-xl flex items-center gap-2 transition-all duration-150 cursor-pointer border-l-4 ${isFocusedRow
                                              ? isDark
                                                ? 'bg-slate-800 border-l-4 border-amber-500 shadow-lg ring-2 ring-amber-500/40 z-10'
                                                : 'bg-amber-50 border-l-4 border-amber-500 shadow-lg ring-2 ring-amber-500/40 z-10'
                                              : isDark
                                                ? 'bg-slate-900/40 hover:bg-slate-900/80 border-l-4 border-transparent hover:border-slate-700'
                                                : 'bg-slate-50 hover:bg-slate-100 border-l-4 border-transparent hover:border-slate-300'
                                            }`}
                                        >
                                          <div className={`w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 ${isFocusedRow
                                              ? 'bg-gradient-to-br from-amber-500 to-orange-500 shadow-lg shadow-amber-500/20'
                                              : isDark ? 'bg-slate-800' : 'bg-slate-200'
                                            }`}>
                                            <Package className={`w-3.5 h-3.5 ${isFocusedRow ? (isDark ? 'text-white' : 'text-amber-900') : isDark ? 'text-slate-400' : 'text-slate-500'}`} />
                                          </div>
                                          <div className="flex flex-1 items-center gap-2 min-w-0">
                                            <span className="inline-flex min-w-[2.35rem] items-center justify-center rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-2 py-1 text-[11px] font-bold text-emerald-400">
                                              {item.storeQty}
                                            </span>
                                            <div className="min-w-0 flex-1">
                                              <ProductNameTooltip 
                                                name={item.name} 
                                                nameSinhala={item.nameSinhala} 
                                                nameSi={item.nameSi}
                                              >
                                                <p className={`truncate text-[11px] font-semibold ${isFocusedRow ? (isDark ? 'text-white' : 'text-amber-900') : isDark ? 'text-slate-200' : 'text-slate-700'}`}>
                                                  {isSinhala ? (item.nameSinhala || item.nameSi || item.name) : item.name}
                                                </p>
                                              </ProductNameTooltip>
                                              <div className="mt-0.5 flex items-center gap-1.5">
                                                <span className={`text-[8px] font-mono ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                                  {item.searchKey}
                                                </span>
                                              </div>
                                            </div>
                                          </div>
                                          <div className="text-right flex-shrink-0 flex items-center gap-1">
                                            <p className={`text-[11px] font-black ${isFocusedRow ? 'text-amber-400' : isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                                              Rs. {Number(item.salesPrice).toFixed(2)}
                                            </p>
                                            {/* ── INLINE QUANTITY CONTROLS (native, no auto-close) ── */}
                                            <div className={`flex items-center gap-0.5 p-0.5 rounded-md flex-shrink-0 ${isDark ? 'bg-slate-800/80' : 'bg-slate-100'}`}>
                                              <button
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  e.preventDefault();
                                                  const currentQty = getItemCartQuantity(items, item.id);
                                                  if (currentQty > 0) {
                                                    const cartItem = items.find(i => i.productId === item.id);
                                                    if (cartItem) {
                                                      const newQty = decrementQuantity(cartItem.quantity, 0.01);
                                                      if (newQty <= 0) {
                                                        removeItem(cartItem.id);
                                                      } else {
                                                        updateItemQuantity(cartItem.id, newQty);
                                                      }
                                                    }
                                                  }
                                                }}
                                                className={`w-4 h-4 rounded flex items-center justify-center text-[7px] font-bold transition-all ${getItemCartQuantity(items, item.id) > 0
                                                    ? isDark ? 'bg-slate-700 hover:bg-slate-600 text-white' : 'bg-white hover:bg-slate-200 text-slate-700 shadow-sm'
                                                    : isDark ? 'text-slate-600 cursor-default' : 'text-slate-300 cursor-default'
                                                  }`}
                                                disabled={getItemCartQuantity(items, item.id) <= 0}
                                              >
                                                <Minus className="w-2 h-2" />
                                              </button>
                                              <span className={`w-4 text-center font-bold text-[8px] tabular-nums ${getItemCartQuantity(items, item.id) > 0
                                                  ? 'text-amber-500'
                                                  : isDark ? 'text-slate-500' : 'text-slate-400'
                                                }`}>
                                                {getItemCartQuantity(items, item.id)}
                                              </span>
                                              <button
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  e.preventDefault();
                                                  const sinhalaName = item.nameSinhala || item.nameSi || item.name;
                                                  const fp: FlattenedProduct = {
                                                    flatId: item.id,
                                                    product: { nameAlt: sinhalaName, sku: item.searchKey, category: activeCategoryPopover } as any,
                                                    displayName: item.name,
                                                    displaySku: item.searchKey,
                                                    retailPrice: Number(item.salesPrice),
                                                    wholesalePrice: Number(item.displayPrice),
                                                    costPrice: Number(item.cost),
                                                    stock: Number(item.storeQty),
                                                    hasDiscount: false,
                                                  } as FlattenedProduct;
                                                  if (item.storeQty > 0) {
                                                    addProductToCart(fp, 1);
                                                    playBeep('add');
                                                  } else {
                                                    playBeep('error');
                                                    toast.error(t('quickCheckout.insufficientStock'));
                                                  }
                                                }}
                                                className={`w-4 h-4 rounded flex items-center justify-center text-[7px] font-bold transition-all ${isDark
                                                    ? 'bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-400'
                                                    : 'bg-emerald-100 hover:bg-emerald-200 text-emerald-700'
                                                  }`}
                                              >
                                                <Plus className="w-2 h-2" />
                                              </button>
                                            </div>
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                ) : (
                                  <div className={`p-4 text-center ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    <Package className="w-8 h-8 mx-auto mb-2 opacity-50" />
                                    <p className="text-xs font-medium">No items found</p>
                                  </div>
                                )}
                              </div>
                            </>
                          </div>
                        );
                      })()}
                    </div>
                  </>
                )}
              </div>

              {/* Right Panel - Checkout Summary */}
              <div className="lg:col-span-4 space-y-2">
                {/* Discount */}
                <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-800/50 border-slate-700' : 'bg-white border-slate-200 shadow-sm'}`}>
                  <div className="flex items-center justify-between mb-1.5">
                    <h3 className={`text-xs font-semibold flex items-center gap-1.5 ${isDark ? 'text-white' : 'text-slate-900'}`}>
                      <Percent className="w-3 h-3" />
                      {t('quickCheckout.discount')}
                    </h3>
                    <kbd className={`px-1 py-0.5 rounded text-[9px] font-mono ${isDark ? 'bg-slate-700 text-slate-300' : 'bg-slate-200 text-slate-600'}`}>F6</kbd>
                  </div>
                  <div className="relative">
                    <span className={`absolute left-3 top-1/2 -translate-y-1/2 text-[11px] font-medium ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>Rs.</span>
                    <input ref={discountInputRef} type="number" min="0" max={computedSubtotal} value={discount || ''} onChange={(e) => setDiscount(Math.max(0, parseFloat(e.target.value) || 0))} onFocus={() => { setIsCartFocused(false); setSelectedCartIndex(-1); setIsPaymentFocused(false); setCurrentMode('discount'); }} onBlur={() => setCurrentMode('search')} placeholder="0" className={`w-full pl-9 pr-3 py-2 text-sm text-right font-bold border-2 rounded-lg focus:outline-none transition-all ${isDark ? 'border-slate-600 bg-slate-700/50 text-white placeholder-slate-500 focus:border-amber-500' : 'border-slate-200 bg-slate-50 text-slate-900 placeholder-slate-400 focus:border-amber-500'}`} />
                  </div>
                </div>

                {/* Received Amount */}
                <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-800/50 border-slate-700' : 'bg-white border-slate-200 shadow-sm'}`}>
                  <div className="flex items-center justify-between mb-1.5">
                    <h3 className={`text-xs font-semibold flex items-center gap-1.5 ${isDark ? 'text-white' : 'text-slate-900'}`}>
                      <Banknote className={`w-3 h-3 ${receivedAmount > 0 && receivedAmount >= computedFinalTotal ? 'text-emerald-500' : ''}`} />
                      {t('invoice.receivedAmount')}
                    </h3>
                    <kbd className={`px-1 py-0.5 rounded text-[9px] font-mono ${isDark ? 'bg-slate-700 text-slate-300' : 'bg-slate-200 text-slate-600'}`}>F7</kbd>
                  </div>
                  <div className="relative">
                    <span className={`absolute left-3 top-1/2 -translate-y-1/2 text-[11px] font-medium ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>Rs.</span>
                    <input ref={receivedAmountInputRef} type="number" min="0" value={receivedAmount || ''} onChange={(e) => handleReceivedAmountChange(e.target.value)} onFocus={() => { setIsCartFocused(false); setSelectedCartIndex(-1); setIsPaymentFocused(false); setCurrentMode('payment'); }} onBlur={() => setCurrentMode('search')} placeholder="0" className={`w-full pl-9 pr-3 py-2 text-sm text-right font-bold border-2 rounded-lg focus:outline-none transition-all ${isDark ? 'border-slate-600 bg-slate-700/50 text-white placeholder-slate-500 focus:border-emerald-500' : 'border-slate-200 bg-slate-50 text-slate-900 placeholder-slate-400 focus:border-emerald-500'}`} />
                  </div>
                  <div className="mt-1.5 grid grid-cols-4 gap-1">
                    {[{ label: 'Exact', value: computedFinalTotal, isExact: true }, { label: '+100', value: Math.ceil(computedFinalTotal / 100) * 100 }, { label: '+500', value: Math.ceil(computedFinalTotal / 500) * 500 }, { label: '+1K', value: Math.ceil(computedFinalTotal / 1000) * 1000 }].map((btn) => (
                      <button key={btn.label} onClick={() => { handleReceivedAmountChange(String(btn.value)); playBeep('add'); }} className={`px-1 py-1 rounded text-[9px] font-medium transition-all ${btn.isExact ? isDark ? 'bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-400 border border-emerald-500/30' : 'bg-emerald-100 hover:bg-emerald-200 text-emerald-700 border border-emerald-200' : isDark ? 'bg-slate-700 hover:bg-slate-600 text-slate-300' : 'bg-slate-100 hover:bg-slate-200 text-slate-600'}`}>{btn.isExact ? '= ' + btn.value.toLocaleString() : btn.label}</button>
                    ))}
                  </div>
                  {(receivedAmount > 0 || paymentMethod === 'credit') && (
                    <div className={`mt-1.5 p-2 rounded-lg ${paymentMethod === 'credit' || changeAmount < 0 ? isDark ? 'bg-amber-500/20 border border-amber-500/30' : 'bg-amber-50 border border-amber-200' : isDark ? 'bg-emerald-500/20 border border-emerald-500/30' : 'bg-emerald-50 border border-emerald-200'}`}>
                      <div className="flex justify-between items-center">
                        <span className={`text-[10px] font-medium ${paymentMethod === 'credit' || changeAmount < 0 ? isDark ? 'text-amber-400' : 'text-amber-700' : isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>{paymentMethod === 'credit' || changeAmount < 0 ? t('invoice.balanceDue', 'Due Balance') : t('invoice.changeAmount', 'Change')}</span>
                        <span className={`text-sm font-bold font-mono ${paymentMethod === 'credit' || changeAmount < 0 ? isDark ? 'text-amber-400' : 'text-amber-600' : isDark ? 'text-emerald-400' : 'text-emerald-600'}`}>Rs. {(paymentMethod === 'credit' ? dueAmount : Math.abs(changeAmount)).toLocaleString('en-US', { minimumFractionDigits: 2 })}</span>
                      </div>
                    </div>
                  )}

                  {/* ── POS Credit / Pending Safeguard for Walk-in Customer ── */}
                  {hasWalkInCreditRisk && (
                    <div className={`mt-2 p-2.5 rounded-xl border flex flex-col gap-2 ${
                      isDark ? 'bg-amber-500/10 border-amber-500/40 text-amber-300' : 'bg-amber-50 border-amber-300 text-amber-900'
                    }`}>
                      <div className="flex items-start gap-1.5">
                        <AlertTriangle className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
                        <div className="min-w-0 flex-1">
                          <p className="text-[11px] font-bold">
                            {isSinhala ? 'Walk-in පාරිභෝගික ණය/හිඟ මුදල් අවවාදයයි' : 'Walk-in Due / Credit Warning'}
                          </p>
                          <p className="text-[10px] leading-tight opacity-90">
                            {isSinhala
                              ? `හිඟ මුදල Rs. ${walkInDueBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}. Walk-in සඳහා හිඟ බිල්පත් තැබිය නොහැක.`
                              : `Due Balance: Rs. ${walkInDueBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}. Walk-in bills must be paid in full.`}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          handleSelectCash();
                          playBeep('add');
                          toast.success(isSinhala ? 'සම්පූර්ණ මුදල ස්වයංක්‍රීයව සටහන් විය' : 'Total amount auto-filled');
                        }}
                        className="w-full py-1.5 px-2 rounded-lg text-[10px] font-extrabold bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-white shadow shadow-amber-500/20 flex items-center justify-center gap-1.5 transition-all active:scale-95 cursor-pointer"
                      >
                        <CheckCircle className="w-3.5 h-3.5" />
                        <span>{isSinhala ? 'සම්පූර්ණ මුදල ස්වයංක්‍රීයව ඇතුළත් කරන්න' : 'Auto-fill Total (Full Payment)'}</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Summary */}
                <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-800/50 border-slate-700' : 'bg-white border-slate-200 shadow-sm'}`}>
                  <h3 className={`text-xs font-semibold mb-2.5 flex items-center gap-1.5 ${isDark ? 'text-white' : 'text-slate-900'}`}>
                    <Calculator className="w-3 h-3" />
                    {t('quickCheckout.summary')}
                  </h3>

                  <div className="space-y-2 text-[11px]">
                    <div className={`flex justify-between ${isDark ? 'text-slate-400' : 'text-slate-600'}`}>
                      <span>{t('quickCheckout.totalItems', 'Total Items')}</span>
                      <span className="font-medium tabular-nums">
                        {items.length} items
                      </span>
                    </div>

                    <div className={`flex justify-between ${isDark ? 'text-slate-400' : 'text-slate-600'}`}>
                      <span>{t('invoice.subtotal')}</span>
                      <span className="font-mono tabular-nums">
                        Rs. {computedSubtotal.toFixed(2)}
                      </span>
                    </div>

                    {computedDiscount > 0 && (
                      <div className="flex justify-between items-center text-red-500">
                        <span>{t('quickCheckout.discount')}</span>
                        <span className="font-mono tabular-nums">- Rs. {computedDiscount.toFixed(2)}</span>
                      </div>
                    )}

                    {computedCustomerProfit > 0 && (
                      <div className={`flex justify-between items-center ${isDark ? 'text-emerald-400' : 'text-emerald-600'}`}>
                        <span className="font-semibold">{t('quickCheckout.customerProfit', 'ඔබ ලැබූ ලාභය')}</span>
                        <span className="font-mono font-bold tabular-nums">
                          Rs. {computedCustomerProfit.toFixed(2)}
                        </span>
                      </div>
                    )}

                    {previousDueBalance > 0 && (
                      <div className={`flex justify-between items-center py-1.5 px-2.5 rounded-lg border text-xs ${
                        isDark ? 'bg-amber-500/10 text-amber-400 border-amber-500/30' : 'bg-amber-50 text-amber-800 border-amber-200'
                      }`}>
                        <span className="font-bold flex items-center gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                          පෙර හිඟ මුදල
                        </span>
                        <span className="font-mono font-bold tabular-nums">
                          Rs. {previousDueBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                      </div>
                    )}

                    <div className={`pt-2 border-t ${isDark ? 'border-slate-700' : 'border-slate-200'}`}>
                      <div className="flex justify-between items-center">
                        <span className={`text-sm font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>
                          {t('invoice.totalAmount')}
                        </span>
                        <span className="text-base font-bold text-emerald-500 tabular-nums font-mono">
                          Rs. {computedFinalTotal.toFixed(2)}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* ── 🌟 Checkout / Save Action Buttons — Clean multi-line wrapping without text overflow or truncation ── */}
                <div className="grid grid-cols-2 gap-2 mt-2">
                  {/* Column 1: Checkout & Print (New) / Update & Print (Edit) — always F12 */}
                  <button
                    type="button"
                    onClick={handleCheckout}
                    disabled={items.length === 0 || isProcessing}
                    className={`w-full py-2.5 px-2 rounded-xl font-extrabold text-xs flex flex-col items-center justify-center gap-1 transition-all min-h-[58px] ${
                      items.length > 0
                        ? 'bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-white shadow-lg shadow-amber-500/30 active:scale-95'
                        : isDark ? 'bg-slate-700 text-slate-500 cursor-not-allowed' : 'bg-slate-200 text-slate-400 cursor-not-allowed'
                    }`}
                  >
                    <span className="flex items-center justify-center gap-1 text-center leading-tight w-full">
                      <Printer className="w-3.5 h-3.5 flex-shrink-0" />
                      <span className="text-[11px] sm:text-xs leading-snug whitespace-normal break-words">
                        {editInvoiceId ? t('quickCheckout.updateAndPrint') : t('quickCheckout.checkoutAndPrint')}
                      </span>
                    </span>
                    <kbd className="px-1.5 py-0.2 rounded bg-white/20 text-[9px] font-mono">F12</kbd>
                  </button>

                  {/* Column 2: Quick Save (New) / Update Invoice (Edit) */}
                  {editInvoiceId ? (
                    <button
                      type="button"
                      onClick={handleUpdateInvoice}
                      disabled={items.length === 0 || isProcessing}
                      className={`w-full py-2.5 px-2 rounded-xl font-extrabold text-xs flex flex-col items-center justify-center gap-1 transition-all min-h-[58px] ${
                        items.length > 0
                          ? 'bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-600 hover:to-teal-600 text-white shadow-lg shadow-emerald-500/30 active:scale-95'
                          : isDark ? 'bg-slate-700 text-slate-500 cursor-not-allowed' : 'bg-slate-200 text-slate-400 cursor-not-allowed'
                      }`}
                    >
                      <span className="flex items-center justify-center gap-1 text-center leading-tight w-full">
                        <CheckCircle className="w-3.5 h-3.5 flex-shrink-0" />
                        <span className="text-[11px] sm:text-xs leading-snug whitespace-normal break-words">
                          {t('quickCheckout.updateInvoice')}
                        </span>
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleQuickSave}
                      disabled={items.length === 0 || isProcessing}
                      className={`w-full py-2.5 px-2 rounded-xl font-extrabold text-xs flex flex-col items-center justify-center gap-1 transition-all min-h-[58px] ${
                        items.length > 0
                          ? 'bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-600 hover:to-teal-600 text-white shadow-lg shadow-emerald-500/30 active:scale-95'
                        : isDark ? 'bg-slate-700 text-slate-500 cursor-not-allowed' : 'bg-slate-200 text-slate-400 cursor-not-allowed'
                      }`}
                    >
                      <span className="flex items-center justify-center gap-1 text-center leading-tight w-full">
                        <CheckCircle className="w-3.5 h-3.5 flex-shrink-0" />
                        <span className="text-[11px] sm:text-xs leading-snug whitespace-normal break-words">
                          {t('quickCheckout.quickSave')}
                        </span>
                      </span>
                      <kbd className="px-1.5 py-0.2 rounded bg-white/20 text-[9px] font-mono">F9</kbd>
                    </button>
                  )}
                </div>

                {/* ── CUSTOMER SELECTION: Searchable Combobox ── */}
              <div ref={customerContainerRef} className={`p-3 rounded-xl border ${isDark ? 'bg-slate-800/50 border-slate-700' : 'bg-white border-slate-200 shadow-sm'}`}>
  <div className="flex items-center justify-between mb-1.5">
    <h3 className={`text-xs font-semibold flex items-center gap-1.5 ${isDark ? 'text-white' : 'text-slate-900'}`}>
      <User className="w-3 h-3" />
      {t('quickCheckout.customerSelection')}
    </h3>
    <kbd className={`px-1 py-0.5 rounded text-[9px] font-mono ${isDark ? 'bg-slate-700 text-slate-300' : 'bg-slate-200 text-slate-600'}`}>F3</kbd>
  </div>
                  <div className="relative">
    <div className={`flex items-center gap-2 px-3 py-2 border-2 rounded-lg transition-all cursor-pointer w-full ${isDark ? 'border-slate-600 bg-slate-700/50 hover:border-slate-500' : 'border-slate-200 bg-slate-50 hover:border-slate-300'}`}>
      <User className={`w-4 h-4 flex-shrink-0 ${isDark ? 'text-slate-400' : 'text-slate-500'}`} />
      <input
        type="text"
        value={customerSearch}
        onChange={(e) => setCustomerSearch(e.target.value)}
        onFocus={() => { setCustomerOpen(true); }}
        placeholder={t('quickCheckout.searchCustomerPlaceholder')}
        className={`flex-1 bg-transparent text-xs font-medium focus:outline-none w-full ${isDark ? 'text-white placeholder-slate-500' : 'text-slate-900 placeholder-slate-400'}`}
      />
      {(!isCurrentCustomerWalkIn || customerSearch || Boolean(editInvoiceId)) && (
        <button
          type="button"
          onClick={() => { 
            const dbWalkIn = customers.find(c => isWalkInCustomer(c));
            setSelectedCustomerId(dbWalkIn?.id || 'default-customer'); 
            setCustomerSearch(''); 
            setCustomerOpen(false); 
          }}
          className={`p-1 rounded flex-shrink-0 transition-colors ${isDark ? 'hover:bg-slate-600' : 'hover:bg-slate-200'}`}
          title="Clear Customer"
        >
          <X className="w-4 h-4 text-slate-400 hover:text-rose-400 cursor-pointer" />
        </button>
      )}
    </div>
                    {customerOpen && (
                      <div className={`absolute left-0 bottom-full mb-1 w-full rounded-lg border shadow-2xl z-50 overflow-hidden backdrop-blur-md ${isDark ? 'bg-slate-800/95 border-slate-700/50' : 'bg-white/95 border-slate-200'}`}>
                        <div className="max-h-32 overflow-y-auto">
                          <button onClick={() => { 
                            const dbWalkIn = customers.find(c => isWalkInCustomer(c));
                            setSelectedCustomerId(dbWalkIn?.id || 'default-customer'); 
                            setCustomerSearch(''); 
                            setCustomerOpen(false); 
                          }}
                            className={`w-full text-left px-3 py-1.5 text-xs font-medium transition-colors ${isCurrentCustomerWalkIn ? 'bg-orange-500/20 text-orange-400' : isDark ? 'text-slate-300 hover:bg-slate-700/50' : 'text-slate-700 hover:bg-slate-100'}`}>
                            <span className="flex items-center gap-2"><User className="w-3 h-3" />{isSinhala ? 'සාමාන්‍ය පාරිභෝගිකයා' : 'Walk-in Customer'}</span>
                          </button>
                          {customersLoading ? (
                            <div className="px-3 py-2 text-xs text-center text-slate-400">Loading customers...</div>
                          ) : (
                            filteredCustomers.filter((c: any) => !isWalkInCustomer(c)).map((c: any) => {
                              const custDue = Number(c.loanBalance ?? c.dueBalance ?? 0);
                              return (
                                <button
                                  key={c.id}
                                  onClick={() => {
                                    setSelectedCustomerId(c.id);
                                    setCustomerSearch(c.name);
                                    setCustomerOpen(false);
                                  }}
                                  className={`w-full flex items-center justify-between px-3 py-1.5 text-xs font-medium transition-colors ${
                                    selectedCustomerId === c.id
                                      ? 'bg-orange-500/20 text-orange-400'
                                      : isDark
                                        ? 'text-slate-300 hover:bg-slate-700/50'
                                        : 'text-slate-700 hover:bg-slate-100'
                                  }`}
                                >
                                  <span className="flex items-center gap-2 truncate">
                                    <Building2 className="w-3 h-3 flex-shrink-0" />
                                    {isSinhala && c.nameSi ? c.nameSi : c.name}
                                  </span>
                                  {custDue > 0 && (
                                    <span className="text-[10px] font-bold text-amber-500 tabular-nums ml-2 flex-shrink-0">
                                      හිඟ: Rs. {custDue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </span>
                                  )}
                                </button>
                              );
                            })
                          )}
                          {!customersLoading && filteredCustomers.length === 0 && customerSearch && (
                            <div className={`px-3 py-1.5 text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>No customers found</div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                  {/* ── "+ New Customer" button — full-width, clean design ── */}
                  <button
    onClick={() => {
      setNewCustName('');
      setNewCustPhone('');
      setNewCustEmail('');
      setNewCustAddress('');
      setShowNewCustomerModal(true);
      setCustomerOpen(false);
    }}
    className={`mt-2 w-full flex items-center justify-center gap-1.5 py-2 rounded-lg border border-dashed text-xs font-semibold transition-all ${isDark ? 'border-slate-700 text-slate-400 hover:border-emerald-500/50 hover:text-emerald-400 hover:bg-emerald-500/5' : 'border-slate-300 text-slate-500 hover:border-emerald-400 hover:text-emerald-600 hover:bg-emerald-50'}`}
    title={t('quickCheckout.newCustomer')}
  >
    <Plus className="w-4 h-4" />
    {t('quickCheckout.newCustomer')}
  </button>
                  {/* Selected Customer Chip / Badge with clear button */}
                  {!isCurrentCustomerWalkIn && selectedCustomerId && (() => {
                    const c = findCustomerById(selectedCustomerId);
                    return c ? (
                      <div className={`mt-2 p-2.5 rounded-xl border flex flex-col gap-2 text-xs transition-all ${
                        isDark ? 'bg-slate-700/40 border-slate-600/60' : 'bg-slate-100/90 border-slate-200'
                      }`}>
                        {/* Top Line: Customer Icon, Name + Phone on the same line, and Cleanly Aligned 'X' Button on Right Edge */}
                        <div className="flex items-center justify-between gap-2 min-w-0">
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <User className="w-3.5 h-3.5 flex-shrink-0 text-amber-500" />
                            <div className="flex items-baseline gap-2 min-w-0 flex-1 overflow-hidden">
                              <span
                                className={`font-bold text-xs truncate ${isDark ? 'text-white' : 'text-slate-900'}`}
                                title={c.name}
                              >
                                {isSinhala && c.nameSi ? c.nameSi : c.name}
                              </span>
                              {c.phone && (
                                <span className={`text-[10px] font-mono flex-shrink-0 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                                  {c.phone}
                                </span>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const dbWalkIn = customers.find(cust => isWalkInCustomer(cust));
                              setSelectedCustomerId(dbWalkIn?.id || 'default-customer');
                              setCustomerSearch('');
                              setCustomerOpen(false);
                            }}
                            className={`p-1 rounded-md transition-colors flex-shrink-0 ${
                              isDark ? 'hover:bg-slate-600 text-slate-400 hover:text-rose-400' : 'hover:bg-slate-200 text-slate-400 hover:text-rose-500'
                            }`}
                            title="Clear Customer"
                          >
                            <X className="w-4 h-4 cursor-pointer" />
                          </button>
                        </div>

                        {/* Bottom Row: Warning Badge for Previous Due Balance DIRECTLY BELOW customer details */}
                        {previousDueBalance > 0 && (
                          <div className={`flex items-center justify-between py-1 px-2.5 rounded-lg border text-[11px] font-bold tabular-nums ${
                            isDark ? 'bg-amber-500/10 text-amber-400 border-amber-500/30' : 'bg-amber-50 text-amber-800 border-amber-200'
                          }`}>
                            <span className="flex items-center gap-1.5 font-semibold">
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-500 flex-shrink-0" />
                              පෙර හිඟ මුදල
                            </span>
                            <span className="font-mono font-bold">
                              Rs. {previousDueBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </span>
                          </div>
                        )}
                      </div>
                    ) : null;
                  })()}

                  {/* ── API-Backed Quick Customer Modal ── */}
                  {showNewCustomerModal && (
                    <>
                      <div className="fixed inset-0 z-[200] bg-black/60 backdrop-blur-sm" />
                      <div className={`fixed z-[201] top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-full max-w-sm rounded-2xl border shadow-2xl p-5 ${isDark ? 'bg-slate-800 border-slate-700/50' : 'bg-white border-slate-200'}`}>
                        {/* Modal header */}
                        <div className="flex items-center justify-between mb-4">
                          <div className="flex items-center gap-2">
                            <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-emerald-500 to-teal-500 flex items-center justify-center">
                              <User className="w-3.5 h-3.5 text-white" />
                            </div>
                            <h3 className={`text-sm font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>
                              Register Customer
                            </h3>
                          </div>
                          <button
                            onClick={() => !isSavingCustomer && setShowNewCustomerModal(false)}
                            className={`p-1 rounded-lg transition-colors ${isDark ? 'hover:bg-slate-700 text-slate-400' : 'hover:bg-slate-100 text-slate-500'}`}
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>

                        {/* Form fields */}
                        <div className="space-y-3">
                          {[
                            { label: 'Name *', value: newCustName, setter: setNewCustName, placeholder: 'Full name', type: 'text' },
                            { label: 'Phone *', value: newCustPhone, setter: setNewCustPhone, placeholder: '07X XXX XXXX', type: 'tel' },
                            { label: 'Email', value: newCustEmail, setter: setNewCustEmail, placeholder: 'email@example.com', type: 'email' },
                            { label: 'Address', value: newCustAddress, setter: setNewCustAddress, placeholder: 'Street, City', type: 'text' },
                          ].map(({ label, value, setter, placeholder, type }) => (
                            <div key={label}>
                              <label className={`block text-[10px] font-semibold uppercase tracking-wider mb-1 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                                {label}
                              </label>
                              <input
                                type={type}
                                value={value}
                                onChange={e => setter(e.target.value)}
                                placeholder={placeholder}
                                className={`w-full px-3 py-2 text-xs font-medium rounded-lg border focus:outline-none focus:ring-2 transition-all ${isDark ? 'bg-slate-700/50 border-slate-600 text-white placeholder-slate-500 focus:border-emerald-500 focus:ring-emerald-500/20' : 'bg-slate-50 border-slate-200 text-slate-900 placeholder-slate-400 focus:border-emerald-400 focus:ring-emerald-200'}`}
                                disabled={isSavingCustomer}
                              />
                            </div>
                          ))}
                        </div>

                        {/* Submit — POST to backend API */}
                        <button
                          onClick={async () => {
                            const trimmedName = newCustName.trim();
                            const trimmedPhone = newCustPhone.trim();
                            if (!trimmedName || !trimmedPhone) {
                              toast.error('Customer name and phone are required');
                              return;
                            }
                            setIsSavingCustomer(true);
                            try {
                              const created: any = await api.post('/customers', {
                                name: trimmedName,
                                phone: trimmedPhone,
                                email: newCustEmail.trim(),
                                address: newCustAddress.trim() || undefined,
                                customerType: 'regular',
                              });
                              // Add to local customers list
                              setCustomers(prev => [...prev, created]);
                              // Auto-select the new customer
                              setSelectedCustomerId(created.id);
                              setCustomerSearch(created.name);
                              setShowNewCustomerModal(false);
                              toast.success(`Customer "${created.name}" registered successfully`);
                            } catch (err: any) {
                              toast.error(err?.message || 'Failed to create customer');
                            } finally {
                              setIsSavingCustomer(false);
                            }
                          }}
                          disabled={isSavingCustomer}
                          className="mt-4 w-full py-2.5 rounded-xl text-sm font-bold bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-600 hover:to-teal-600 text-white shadow shadow-emerald-500/30 transition-all disabled:opacity-50"
                        >
                          {isSavingCustomer ? (
                            <span className="flex items-center justify-center gap-2">
                              <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                              Saving...
                            </span>
                          ) : (
                            'Save Customer'
                          )}
                        </button>
                      </div>
                    </>
                  )}
                </div>

                {/* Payment Method */}
                <div ref={paymentRef} tabIndex={-1} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsPaymentFocused(false); }} className={`p-3 rounded-xl border outline-none transition-all ${isPaymentFocused ? isDark ? 'bg-slate-800/50 border-blue-500/50 ring-1 ring-blue-500/20' : 'bg-white border-blue-400 ring-1 ring-blue-200 shadow' : isDark ? 'bg-slate-800/50 border-slate-700' : 'bg-white border-slate-200 shadow-sm'}`}>
                  <div className="flex items-center justify-between mb-1.5">
                    <h3 className={`text-xs font-semibold flex items-center gap-1.5 ${isDark ? 'text-white' : 'text-slate-900'}`}>
                      <CreditCard className="w-3 h-3" />
                      {t('quickCheckout.paymentMethod')}
                    </h3>
                    <kbd className={`px-1 py-0.5 rounded text-[9px] font-mono ${isDark ? 'bg-slate-700 text-slate-300' : 'bg-slate-200 text-slate-600'}`}>F5</kbd>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button onClick={() => { handleSelectCash(); playBeep('add'); }} className={`flex items-center justify-center gap-1.5 p-2 rounded-lg text-xs font-medium transition-all ${paymentMethod === 'cash' ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow shadow-emerald-500/30' : isDark ? 'bg-slate-700 text-slate-300 hover:bg-slate-600' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
                      <Banknote className="w-3.5 h-3.5" />
                      {t('invoice.cash')}
                    </button>
                    <button onClick={() => { handleSelectCredit(); playBeep('add'); }} className={`flex items-center justify-center gap-1.5 p-2 rounded-lg text-xs font-medium transition-all ${paymentMethod === 'credit' ? 'bg-gradient-to-r from-blue-500 to-cyan-500 text-white shadow shadow-blue-500/30' : isDark ? 'bg-slate-700 text-slate-300 hover:bg-slate-600' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
                      <CreditCard className="w-3.5 h-3.5" />
                      {t('quickCheckout.credit')}
                    </button>
                  </div>
                </div>

              </div>
            </div>
          </div>{/* end flex-1 inner grid wrapper */}

          {/* ── RECEIPT PREVIEW COLUMN — visible on xl+ ── */}
          {/* ORDER CONTRACT: the live `items` state array is passed straight to
              ThermalReceiptPreview / generateReceiptHTML with NO intermediate
              sort() — the preview always mirrors the exact cart sequence.
          {/* CONTAINER VIEWPORT CONTRACT: h-[calc(100vh-140px)] bounds the preview
              to the viewport so internal overflow scrolls cleanly down to the footer. */}
          <div className="xl:block w-[420px] xl:w-[460px] 2xl:w-[480px] flex-shrink-0 sticky top-[52px] self-start min-w-0 h-[calc(100vh-140px)] max-h-[calc(100vh-140px)] flex flex-col">
            <ThermalReceiptPreview
              items={items}
              discount={computedDiscount}
              receivedAmount={receivedAmount}
              paymentMethod={paymentMethod}
              subtotal={computedSubtotal}
              total={computedFinalTotal}
              customer={
                !isCurrentCustomerWalkIn && selectedCustomerObj
                  ? {
                      ...selectedCustomerObj,
                      loanBalance: previousDueBalance,
                      dueBalance: previousDueBalance,
                    }
                  : null
              }
              invoiceNumber={previewInvoiceNumber}
              language={isSinhala ? 'si' : 'en'}
              cashierName={currentUser?.name || 'Admin User'}
            />
          </div>
        </div>{/* end outer flex gap-4 */}
      </div>{/* end w-full px-6 py-3 */}

      {!isMobile && (
        <ShortcutHintsBar
          currentStep={currentStep === 'products' ? 'products' : 'review'}
          currentMode={currentMode}
          isQuickCheckout={true}
          onShowFullMap={() => setShowShortcutMap(true)}
        />
      )}

      {/* ── Unified Product Form Modal ── */}
      <ProductFormModal
        isOpen={showProductFormModal}
        onClose={() => setShowProductFormModal(false)}
        mode="create"
        initialData={null}
      />

      {/* ── Floating Category Hover Preview ── */}
      <CategoryHoverPreview
        data={hoverData}
        position={hoverPos}
        isVisible={isHoverVisible}
      />
    </div>
  );
};
