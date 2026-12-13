import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useTheme } from '../contexts/ThemeContext';
import { useTranslation } from 'react-i18next';
import { useIsMobile } from '../hooks/use-mobile';
import { useCatalog } from '../contexts/CatalogContext';
import { useAuth } from '../contexts/AuthContext';
import { Category } from '../types/index';
import { resolveImageUrl, extractGoogleDriveFileId } from '../lib/utils';
import { CategoryFormModal } from '../components/modals/CategoryFormModal';
import { DeleteConfirmationModal } from '../components/modals/DeleteConfirmationModal';
import { CategoryProductsModal } from '../components/modals/CategoryProductsModal';
import { CellPopover } from '../components/CellPopover';
import { DisplaySettingsModal } from '../components/modals/DisplaySettingsModal';
import { CategoryHoverPreview, useCategoryHoverPreview } from '../components/categories/CategoryHoverPreview';
import { 
  Plus, Search, Edit2, Trash2, FolderTree, Package, Layers, Tag,
  RefreshCw, Pencil, X, Eye, EyeOff, Settings2, Lock,
  ChevronLeft, ChevronRight as ChevronRightIcon,
  ChevronsLeft, ChevronsRight, GripVertical,
  SortAsc, SortDesc, Hash, ArrowDownAZ, ArrowUp, ArrowDown,
} from 'lucide-react';
import SortButton from '../components/ui/SortButton';
import { MoreVertical } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '../components/ui/dropdown-menu';

const ROWS_PER_PAGE_OPTIONS = [10, 25, 50, 100];
const HARDWARE_CATEGORY_NAME = 'HARDWARE';
const isHardwareCategory = (cat: Category) => cat.name.trim().toUpperCase() === HARDWARE_CATEGORY_NAME;

export type CategorySortField = 'name' | 'sortOrder' | 'description' | 'usage';

export const Categories: React.FC = () => {
  const { theme } = useTheme();
  const { t } = useTranslation();
  const { user: currentUser } = useAuth();
  const isMobile = useIsMobile();
  const isDark = theme === 'dark';

  const { 
    categories, 
    inventoryItems, 
    addCategory, 
    updateCategory, 
    patchCategory,
    deleteCategory,
    refreshCategories,
    isCategoriesLoading,
  } = useCatalog();

  const [searchQuery, setSearchQuery] = useState('');
  const [sortField, setSortField] = useState<CategorySortField>('name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [isFormModalOpen, setIsFormModalOpen] = useState(false);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [isSavingCategory, setIsSavingCategory] = useState(false);
  const [isDeletingCategory, setIsDeletingCategory] = useState(false);
  const [isDisplaySettingsOpen, setIsDisplaySettingsOpen] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<Category | null>(null);
  const [categoryProductsModalCategory, setCategoryProductsModalCategory] = useState<Category | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(25);

  const { i18n } = useTranslation();
  const isSinhala = i18n.language === 'si';

  // ── Floating Category Hover Preview state ──
  const { hoverData, position: hoverPos, isVisible: isHoverVisible, showHoverPreview, hideHoverPreview } = useCategoryHoverPreview();

  // ── Cell Popover state — for text fields (name, nameSinhala, description) ──
  const [cellPopover, setCellPopover] = useState<{
    category: Category;
    field: 'name' | 'nameSinhala' | 'description';
    anchorRect: DOMRect;
  } | null>(null);

  // ── DYNAMIC USAGE COUNTER: Counts inventoryItems by categoryId ──
  const getUsageCount = useCallback((categoryId: string, categoryName: string) => {
    const countById = inventoryItems.filter(p => p.categoryId === categoryId).length;
    if (countById > 0) return countById;
    const normalizedCatName = categoryName.trim().toLowerCase();
    return inventoryItems.filter(p =>
      p.productCategory.trim().toLowerCase() === normalizedCatName
    ).length;
  }, [inventoryItems]);

  // Check if category has active filters
  const hasActiveFilters = searchQuery.length > 0;

  const handleSort = (field: CategorySortField) => {
    if (sortField === field) {
      setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortOrder('asc');
    }
  };

  /**
   * Toggles category quick-sort criteria bidirectionally (Click-to-Flip):
   * - If criterion is NOT active: Activates the primary direction (asc for sortOrder/name, desc for usage).
   * - If criterion is ALREADY active: Flips the direction between asc <-> desc.
   *
   * @param field - 'sortOrder' (Display Index), 'name' (Category Name), or 'usage' (Product Usage Count)
   */
  const handleCategorySortToggle = useCallback((field: CategorySortField) => {
    if (sortField === field) {
      setSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortOrder(field === 'usage' ? 'desc' : 'asc');
    }
  }, [sortField]);

  /**
   * Filters and sorts categories with HARDWARE pinned strictly to Row 0:
   * - `name`: Alphabetical name sorting with locale collation.
   * - `sortOrder`: Explicit numerical category display index (0, 1, 2, ...).
   * - `usage`: Total live inventory product count associated with the category.
   * - `description`: Alphabetical description comparison.
   */
  const filteredCategories = useMemo(() => {
    const hardwareCat = categories.find(isHardwareCategory);
    const otherCats = categories.filter(cat => !isHardwareCategory(cat));

    const filteredOthers = otherCats.filter(cat => {
      if (!searchQuery) return true;
      const q = searchQuery.toLowerCase();
      return cat.name.toLowerCase().includes(q) ||
        (cat.nameSinhala && cat.nameSinhala.includes(q)) ||
        (cat.description && cat.description.toLowerCase().includes(q));
    }).sort((a, b) => {
      let comparison = 0;
      switch (sortField) {
        case 'name':
          comparison = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
          break;
        case 'sortOrder':
          comparison = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
          break;
        case 'description':
          comparison = (a.description || '').localeCompare(b.description || '');
          break;
        case 'usage':
          comparison = getUsageCount(a.id, a.name) - getUsageCount(b.id, b.name);
          break;
      }
      return sortOrder === 'asc' ? comparison : -comparison;
    });

    return hardwareCat ? [hardwareCat, ...filteredOthers] : filteredOthers;
  }, [categories, searchQuery, sortField, sortOrder, getUsageCount]);

  // Pagination
  const totalPages = Math.ceil(filteredCategories.length / rowsPerPage);
  const paginatedCategories = useMemo(() => {
    const startIndex = (currentPage - 1) * rowsPerPage;
    return filteredCategories.slice(startIndex, startIndex + rowsPerPage);
  }, [filteredCategories, currentPage, rowsPerPage]);

  // Reset page when filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, sortField, sortOrder, rowsPerPage]);

  // Stats
  const totalCategories = categories.length;
  const categoriesWithProducts = categories.filter(cat => getUsageCount(cat.id, cat.name) > 0).length;
  const totalLiveUsage = categories.reduce((s, c) => s + getUsageCount(c.id, c.name), 0);

  const handleAddCategory = () => {
    setSelectedCategory(null);
    setIsFormModalOpen(true);
  };

  const handleEditCategory = (category: Category) => {
    setSelectedCategory(category);
    setIsFormModalOpen(true);
  };

  const handleDeleteCategory = (category: Category) => {
    setSelectedCategory(category);
    setIsDeleteModalOpen(true);
  };

  const handleSaveCategory = async (categoryData: Partial<Category>) => {
    setIsSavingCategory(true);
    try {
      if (selectedCategory) {
        await updateCategory(selectedCategory.id, categoryData);
      } else {
        await addCategory(categoryData);
      }
      setIsFormModalOpen(false);
    } finally {
      setIsSavingCategory(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!selectedCategory) return;
    setIsDeletingCategory(true);
    try {
      await deleteCategory(selectedCategory.id);
      setIsDeleteModalOpen(false);
      setSelectedCategory(null);
    } catch {
      // deleteCategory already displays warning/error toast
    } finally {
      setIsDeletingCategory(false);
    }
  };

  // ── Inline cell save handler ──
  const handleCellSave = useCallback(async (category: Category, field: string, value: string | number) => {
    await patchCategory(category.id, { [field]: String(value) });
    setCellPopover(null);
  }, [patchCategory]);

  // ── Open cell popover from click event ──
  const openCellPopover = useCallback((
    category: Category,
    field: 'name' | 'nameSinhala' | 'description',
    e: React.MouseEvent
  ) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setCellPopover({ category, field, anchorRect: rect });
  }, []);

  // Calculate pagination info
  const startItem = (currentPage - 1) * rowsPerPage + 1;
  const endItem = Math.min(currentPage * rowsPerPage, filteredCategories.length);

  // ── Get display name based on active language ──
  const getDisplayName = useCallback((category: Category): string => {
    if (isSinhala) {
      return category.nameSinhala || category.name;
    }
    return category.name;
  }, [isSinhala]);

  return (
    <div className={`space-y-4 ${isMobile ? 'pb-20' : ''}`}>
      {/* ── Floating Cell Popover (for text fields) ── */}
      {cellPopover && (
        <CellPopover
          value={cellPopover.category[cellPopover.field] || ''}
          fieldLabel={cellPopover.field === 'name' ? 'Category Name' : cellPopover.field === 'nameSinhala' ? 'Sinhala Name' : 'Description'}
          type="text"
          anchorRect={cellPopover.anchorRect}
          onSave={(val) => handleCellSave(cellPopover.category, cellPopover.field, val)}
          onClose={() => setCellPopover(null)}
        />
      )}

      {/* ── Display Settings Modal ── */}
      <DisplaySettingsModal
        isOpen={isDisplaySettingsOpen}
        onClose={() => setIsDisplaySettingsOpen(false)}
      />

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className={`text-xl font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>
            Product Category
          </h1>
          <p className={`text-xs mt-0.5 ${isDark ? 'text-slate-400' : 'text-slate-600'}`}>
            {t('categories.subtitle')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button 
            onClick={() => setIsDisplaySettingsOpen(true)}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg font-medium transition-all text-xs border ${
              isDark 
                ? 'bg-slate-700 text-slate-300 hover:bg-slate-600 border-slate-600' 
                : 'bg-white text-slate-600 hover:bg-slate-50 border-slate-200'
            }`}
          >
            <Settings2 className="w-3.5 h-3.5" />
            Display
          </button>
          <button 
            onClick={handleAddCategory}
            className="flex items-center gap-1.5 px-3 py-2 bg-gradient-to-r from-orange-500 to-rose-500 hover:from-orange-600 hover:to-rose-600 text-white rounded-lg font-medium transition-all shadow shadow-orange-500/20 text-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            {t('categories.addCategory')}
          </button>
        </div>
      </div>

      {/* Stats Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        {[
          { icon: FolderTree, gradient: 'from-blue-500/20 to-cyan-500/20', color: 'text-blue-400', value: totalCategories, label: t('categories.totalCategories') },
          { icon: Package, gradient: 'from-emerald-500/20 to-teal-500/20', color: 'text-emerald-400', value: categoriesWithProducts, label: t('categories.withProducts') },
          { icon: Tag, gradient: 'from-amber-500/20 to-orange-500/20', color: 'text-amber-400', value: totalLiveUsage, label: t('categories.totalUsage') },
          { icon: Layers, gradient: 'from-purple-500/20 to-pink-500/20', color: 'text-purple-400', value: Math.round(totalLiveUsage / Math.max(totalCategories, 1)), label: t('categories.avgUsage') },
        ].map((item, i) => {
          const Icon = item.icon;
          return (
            <div key={i} className={`p-3 rounded-lg border ${isDark ? 'bg-slate-800/30 border-slate-700/50' : 'bg-white border-slate-200 shadow-sm'}`}>
              <div className="flex items-center gap-2.5">
                <div className={`p-2 rounded-lg bg-gradient-to-br ${item.gradient}`}>
                  <Icon className={`w-4 h-4 ${item.color}`} />
                </div>
                <div>
                  <p className={`text-lg font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>{item.value}</p>
                  <p className={`text-[10px] ${isDark ? 'text-slate-500' : 'text-slate-500'}`}>{item.label}</p>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* ── Toolbar ── */}
      <div className={`p-3 rounded-lg border ${isDark ? 'bg-slate-800/50 border-slate-700/50' : 'bg-white border-slate-200 shadow-sm'}`}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[180px] max-w-sm">
            <Search className={`absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 ${isDark ? 'text-slate-400' : 'text-slate-500'}`} />
            <input type="text"
              placeholder={t('categories.searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className={`w-full pl-8 pr-9 py-1.5 text-xs border rounded-lg focus:outline-none focus:ring-1 focus:ring-orange-500/50 focus:border-orange-500/50 transition-all ${
                isDark ? 'bg-slate-900/50 border-slate-700 text-white placeholder:text-slate-500' : 'bg-slate-50 border-slate-200'
              }`}
            />
            {searchQuery.length > 0 && (
              <button onClick={() => setSearchQuery('')}
                className={`absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded transition-colors ${isDark ? 'text-slate-400 hover:text-white hover:bg-slate-700' : 'text-slate-400 hover:text-slate-700 hover:bg-slate-200'}`}>
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* ── Quick Sort Toolbar ── */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {/* Button 1: Index Order Toggle */}
            <button
              type="button"
              onClick={() => handleCategorySortToggle('sortOrder')}
              className={`h-7 px-2.5 text-xs rounded-lg font-medium flex items-center gap-1.5 border transition-all cursor-pointer ${
                sortField === 'sortOrder'
                  ? 'border-amber-500/70 bg-amber-500/10 text-amber-400 shadow-sm'
                  : isDark
                    ? 'border-slate-700/60 bg-slate-800/80 text-slate-300 hover:border-amber-500/50 hover:text-white'
                    : 'border-slate-300 bg-slate-100 text-slate-700 hover:border-amber-500/50 hover:bg-slate-200'
              }`}
              title={
                sortField === 'sortOrder'
                  ? (sortOrder === 'asc' ? 'අනුපිළිවෙළ: Index 0→N (ක්ලික් කර පෙරළන්න / Click to Flip)' : 'අනුපිළිවෙළ: Index N→0 (ක්ලික් කර පෙරළන්න / Click to Flip)')
                  : 'අනුපිළිවෙළ (Index 0→N)'
              }
            >
              <Hash className="w-3.5 h-3.5" />
              <span>අනුපිළිවෙළ</span>
              {sortField === 'sortOrder' && (
                sortOrder === 'asc' ? (
                  <ArrowUp className="w-3 h-3 text-amber-400 animate-in fade-in" />
                ) : (
                  <ArrowDown className="w-3 h-3 text-amber-400 animate-in fade-in" />
                )
              )}
            </button>

            {/* Button 2: Alphabetical Name Toggle */}
            <button
              type="button"
              onClick={() => handleCategorySortToggle('name')}
              className={`h-7 px-2.5 text-xs rounded-lg font-medium flex items-center gap-1.5 border transition-all cursor-pointer ${
                sortField === 'name'
                  ? 'border-amber-500/70 bg-amber-500/10 text-amber-400 shadow-sm'
                  : isDark
                    ? 'border-slate-700/60 bg-slate-800/80 text-slate-300 hover:border-amber-500/50 hover:text-white'
                    : 'border-slate-300 bg-slate-100 text-slate-700 hover:border-amber-500/50 hover:bg-slate-200'
              }`}
              title={
                sortField === 'name'
                  ? (sortOrder === 'asc' ? 'නම: A→Z (ක්ලික් කර පෙරළන්න / Click to Flip)' : 'නම: Z→A (ක්ලික් කර පෙරළන්න / Click to Flip)')
                  : 'නම (A→Z)'
              }
            >
              <ArrowDownAZ className="w-3.5 h-3.5" />
              <span>නම</span>
              {sortField === 'name' && (
                sortOrder === 'asc' ? (
                  <ArrowUp className="w-3 h-3 text-amber-400 animate-in fade-in" />
                ) : (
                  <ArrowDown className="w-3 h-3 text-amber-400 animate-in fade-in" />
                )
              )}
            </button>

            {/* Button 3: Highest/Lowest Product Usage Count Toggle */}
            <button
              type="button"
              onClick={() => handleCategorySortToggle('usage')}
              className={`h-7 px-2.5 text-xs rounded-lg font-medium flex items-center gap-1.5 border transition-all cursor-pointer ${
                sortField === 'usage'
                  ? 'border-amber-500/70 bg-amber-500/10 text-amber-400 shadow-sm'
                  : isDark
                    ? 'border-slate-700/60 bg-slate-800/80 text-slate-300 hover:border-amber-500/50 hover:text-white'
                    : 'border-slate-300 bg-slate-100 text-slate-700 hover:border-amber-500/50 hover:bg-slate-200'
              }`}
              title={
                sortField === 'usage'
                  ? (sortOrder === 'desc' ? 'භාවිතය: වැඩිම මුලින් (ක්ලික් කර පෙරළන්න / Click to Flip)' : 'භාවිතය: අඩුම මුලින් (ක්ලික් කර පෙරළන්න / Click to Flip)')
                  : 'භාවිතය (වැඩිම <-> අඩුම)'
              }
            >
              <Layers className="w-3.5 h-3.5" />
              <span>භාවිතය</span>
              {sortField === 'usage' && (
                sortOrder === 'desc' ? (
                  <ArrowDown className="w-3 h-3 text-amber-400 animate-in fade-in" />
                ) : (
                  <ArrowUp className="w-3 h-3 text-amber-400 animate-in fade-in" />
                )
              )}
            </button>
          </div>

          <SortButton currentSortOrder={sortOrder} onSortToggle={() => setSortOrder(s => s === 'asc' ? 'desc' : 'asc')} />
          
          <button
            onClick={refreshCategories}
            disabled={isCategoriesLoading}
            className={`p-1.5 rounded-lg transition-all ${isDark ? 'hover:bg-slate-700 text-slate-400' : 'hover:bg-slate-100 text-slate-500'} disabled:opacity-50`}
            title="Refresh"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isCategoriesLoading ? 'animate-spin' : ''}`} />
          </button>

          <span className={`text-[10px] font-medium ml-auto ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
            {filteredCategories.length} categories
          </span>
        </div>
      </div>

      {/* ── TABLE ── */}
      <div className={`rounded-lg border overflow-hidden ${isDark ? 'bg-slate-900/95 border-slate-700/50' : 'bg-white border-slate-200 shadow-sm'}`}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[800px]">
            <thead className={isDark ? 'bg-slate-800/80' : 'bg-slate-50'}>
              <tr>
                {[
                  { field: 'name' as CategorySortField, label: 'Name', align: 'left' as const },
                  { field: 'sortOrder' as CategorySortField, label: 'Sort', align: 'center' as const },
                  { label: 'Visible', align: 'center' as const },
                  { field: 'description' as CategorySortField, label: t('common.description'), align: 'left' as const },
                  { field: 'usage' as CategorySortField, label: t('categories.usage'), align: 'right' as const },
                  { label: t('common.actions'), align: 'center' as const },
                ].map((col, i) => (
                  <th key={i}
                    onClick={() => 'field' in col && col.field && handleSort(col.field)}
                    className={`px-2 py-2 text-[10px] font-semibold uppercase tracking-wider whitespace-nowrap ${
                      col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : 'text-left'
                    } ${'field' in col && col.field ? 'cursor-pointer select-none hover:text-orange-500 transition-colors' : ''} ${
                      isDark ? 'text-slate-400' : 'text-slate-500'
                    }`}>
                    <div className={`flex items-center gap-1 ${
                      col.align === 'right' ? 'justify-end' : col.align === 'center' ? 'justify-center' : 'justify-start'
                    }`}>
                      <span>{col.label}</span>
                      {'field' in col && col.field && sortField === col.field && (
                        sortOrder === 'asc' 
                          ? <SortAsc className="w-3 h-3 text-orange-500" /> 
                          : <SortDesc className="w-3 h-3 text-orange-500" />
                      )}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className={`divide-y ${isDark ? 'divide-slate-700/40' : 'divide-slate-200'}`}>
              {isCategoriesLoading ? (
                <>
                  {Array.from({ length: 8 }).map((_, rIdx) => (
                    <tr
                      key={rIdx}
                      className={`animate-pulse ${
                        isDark ? (rIdx % 2 === 0 ? 'bg-slate-900/40' : 'bg-slate-900/20') : rIdx % 2 === 0 ? 'bg-white' : 'bg-slate-50/50'
                      }`}
                    >
                      <td className="px-3 py-3">
                        <div className="flex items-center gap-2.5">
                          <div className={`w-8 h-8 rounded-lg ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} />
                          <div className={`h-4 rounded-full w-32 ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} />
                        </div>
                      </td>
                      <td className="px-3 py-3"><div className={`h-4 rounded-full w-24 ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} /></td>
                      <td className="px-3 py-3"><div className={`h-4 rounded-full w-36 ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} /></td>
                      <td className="px-3 py-3"><div className={`h-6 rounded-full w-16 mx-auto ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} /></td>
                      <td className="px-3 py-3"><div className={`h-4 rounded-full w-12 mx-auto ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} /></td>
                      <td className="px-3 py-3">
                        <div className="flex items-center justify-end gap-1.5">
                          <div className={`h-7 w-7 rounded-lg ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} />
                          <div className={`h-7 w-7 rounded-lg ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} />
                        </div>
                      </td>
                    </tr>
                  ))}
                </>
              ) : paginatedCategories.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center">
                    <FolderTree className={`w-10 h-10 mx-auto mb-3 ${isDark ? 'text-slate-600' : 'text-slate-300'}`} />
                    <p className={`text-sm font-medium ${isDark ? 'text-slate-300' : 'text-slate-600'}`}>
                      {searchQuery ? 'No categories match your search' : 'No categories yet'}
                    </p>
                  </td>
                </tr>
              ) : (
                paginatedCategories.map((category) => (
                  <tr key={category.id} className={`transition-colors ${isDark ? 'hover:bg-slate-700/25' : 'hover:bg-slate-50'}`}>
                    {/* Name & Image — unified column with i18n routing & Hover Preview */}
                    <td className="px-2 py-1.5 relative group">
                      <div className="flex items-center gap-2.5">
                        {/* Category Image / Avatar Thumbnail — Hover preview popup and click to Edit Modal */}
                        <div
                          onClick={(e) => {
                            e.stopPropagation();
                            handleEditCategory(category);
                          }}
                          onMouseEnter={(e) => showHoverPreview(e, { category, productCount: getUsageCount(category.id, category.name) })}
                          onMouseLeave={hideHoverPreview}
                          className="w-10 h-10 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700/80 bg-gradient-to-br from-orange-500/10 to-rose-500/10 flex items-center justify-center flex-shrink-0 shadow-xs relative cursor-pointer group/thumb hover:border-orange-500/80 hover:shadow-md transition-all duration-200"
                          title={t('categories.clickToEdit', 'Click to edit category')}
                        >
                          {category.imageUrl ? (
                            <img
                              src={resolveImageUrl(category.imageUrl)}
                              alt={getDisplayName(category)}
                              referrerPolicy="no-referrer"
                              loading="lazy"
                              className="w-full h-full object-contain transition-transform duration-200 group-hover/thumb:scale-110"
                              onError={(e) => {
                                // Automatic fallback to alternative Google CDN if thumbnail fails
                                const target = e.currentTarget;
                                const fileId = extractGoogleDriveFileId(category.imageUrl || target.src);
                                if (fileId && !target.dataset.fallbackTried) {
                                  target.dataset.fallbackTried = "true";
                                  target.src = `https://lh3.googleusercontent.com/d/${fileId}=w1000`;
                                } else {
                                  (e.currentTarget as HTMLElement).style.display = 'none';
                                  const fallback = e.currentTarget.parentElement?.querySelector('.cat-fallback');
                                  if (fallback) (fallback as HTMLElement).classList.remove('hidden');
                                }
                              }}
                            />
                          ) : null}
                          <div className={`cat-fallback ${category.imageUrl ? 'hidden' : 'flex'} items-center justify-center w-full h-full`}>
                            {category.name ? (
                              <span className="text-[11px] font-bold text-orange-500 font-mono">
                                {category.name.slice(0, 2).toUpperCase()}
                              </span>
                            ) : (
                              <FolderTree className="w-4 h-4 text-orange-400" />
                            )}
                          </div>

                          {/* Hover Overlay with Edit Pencil Icon */}
                          <div className="absolute inset-0 bg-black/40 opacity-0 group-hover/thumb:opacity-100 transition-opacity duration-150 flex items-center justify-center backdrop-blur-[0.5px]">
                            <Pencil className="w-3.5 h-3.5 text-white drop-shadow-sm" />
                          </div>
                        </div>

                        {/* Category Name & Sinhala Name (Clickable for inline cell edit) */}
                        <div 
                          className="flex flex-col min-w-0 flex-1 cursor-pointer"
                          onClick={(e) => openCellPopover(category, isSinhala ? 'nameSinhala' : 'name', e)}
                        >
                          <div className="flex items-center gap-1.5">
                            <span className={`text-xs font-semibold ${isDark ? 'text-white' : 'text-slate-900'}`}>
                              {getDisplayName(category)}
                            </span>
                            {isHardwareCategory(category) && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-gradient-to-r from-orange-500 to-rose-500 text-white text-[8px] font-black uppercase tracking-wider shadow-xs">
                                <Lock className="w-2 h-2" />
                                MAIN
                              </span>
                            )}
                          </div>
                          {category.nameSinhala && !isSinhala && (
                            <span className={`text-[10px] ${isDark ? 'text-slate-400' : 'text-slate-500'} truncate`}>
                              {category.nameSinhala}
                            </span>
                          )}
                          {isSinhala && category.name && (
                            <span className={`text-[10px] ${isDark ? 'text-slate-400' : 'text-slate-500'} truncate`}>
                              {category.name}
                            </span>
                          )}
                        </div>
                      </div>
                      <span 
                        onClick={(e) => openCellPopover(category, isSinhala ? 'nameSinhala' : 'name', e)}
                        className={`absolute -right-0.5 top-1/2 -translate-y-1/2 w-4 h-4 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-all duration-150 cursor-pointer ${
                          isDark ? 'text-slate-500' : 'text-slate-400'
                        }`}
                      >
                        <Pencil className="w-3 h-3" />
                      </span>
                    </td>

                    {/* Sort Order */}
                    <td className="px-2 py-1.5 text-center">
                      <span className={`text-[11px] font-mono font-bold ${isDark ? 'text-purple-400' : 'text-purple-600'}`}>
                        {category.sortOrder}
                      </span>
                    </td>

                    {/* Visible */}
                    <td className="px-2 py-1.5 text-center">
                      {category.showInQuickInvoice ? (
                        <div className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-500 text-[9px] font-medium">
                          <Eye className="w-2.5 h-2.5" />
                          Yes
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-slate-500/10 text-slate-500 text-[9px] font-medium">
                          <EyeOff className="w-2.5 h-2.5" />
                          No
                        </div>
                      )}
                    </td>

                    {/* Description */}
                    <td
                      className="px-2 py-1.5 relative group cursor-pointer"
                      onClick={(e) => openCellPopover(category, 'description', e)}
                    >
                      <span className={`text-[11px] ${isDark ? 'text-slate-400' : 'text-slate-600'} line-clamp-1`}>
                        {category.description || '-'}
                      </span>
                      <span className={`absolute -right-0.5 top-1/2 -translate-y-1/2 w-4 h-4 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-all duration-150 ${
                        isDark ? 'text-slate-500' : 'text-slate-400'
                      }`}>
                        <Pencil className="w-3 h-3" />
                      </span>
                    </td>

                    {/* Usage Count — Clickable Badge opens CategoryProductsModal */}
                    <td className="px-2 py-1.5 text-right">
                      <button
                        onClick={() => setCategoryProductsModalCategory(category)}
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-medium cursor-pointer hover:scale-105 transition-all ${
                          isDark
                            ? 'bg-blue-500/20 text-blue-400 border border-blue-500/30 hover:bg-blue-500/30 hover:border-blue-400/50'
                            : 'bg-blue-100 text-blue-700 border border-blue-200 hover:bg-blue-200 hover:border-blue-300'
                        }`}
                        title={`View ${getUsageCount(category.id, category.name)} products in ${getDisplayName(category)}`}
                      >
                        <Package className="w-2.5 h-2.5" />
                        {getUsageCount(category.id, category.name)}
                      </button>
                    </td>

                    {/* 🌟 Categories Action Dropdown Menu */}
                    <td className="px-2 py-1.5 text-center">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            className={`p-1.5 rounded-lg transition-all active:scale-90 outline-none ${
                              isDark
                                ? 'text-slate-400 hover:text-white hover:bg-slate-800 data-[state=open]:bg-amber-500/20 data-[state=open]:text-amber-400'
                                : 'text-slate-500 hover:text-slate-900 hover:bg-slate-100 data-[state=open]:bg-amber-100 data-[state=open]:text-amber-700'
                            }`}
                            title="Actions"
                          >
                            <MoreVertical className="w-4 h-4" />
                          </button>
                        </DropdownMenuTrigger>

                        <DropdownMenuContent
                          align="end"
                          className={`w-44 rounded-xl border shadow-2xl backdrop-blur-xl p-1 text-left ${
                            isDark
                              ? 'bg-slate-900/98 border-slate-700/80 text-slate-200'
                              : 'bg-white/98 border-slate-200 text-slate-700'
                          }`}
                        >
                          {/* Edit Action */}
                          <DropdownMenuItem
                            onClick={() => handleEditCategory(category)}
                            className={`flex items-center gap-2 px-2.5 py-1.5 text-xs font-semibold cursor-pointer rounded-lg transition-colors ${
                              isDark
                                ? 'text-slate-300 hover:bg-slate-800 hover:text-white focus:bg-slate-800 focus:text-white'
                                : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900 focus:bg-slate-100 focus:text-slate-900'
                            }`}
                          >
                            <Edit2 className={`w-3.5 h-3.5 ${isDark ? 'text-orange-400' : 'text-orange-600'}`} />
                            <span>{t('common.actionsList.edit')}</span>
                          </DropdownMenuItem>

                          {/* Delete Action (Admin Only) */}
                          {currentUser?.role === 'ADMIN' && (
                            <>
                              <DropdownMenuSeparator className={isDark ? 'bg-slate-800' : 'bg-slate-100'} />
                              <DropdownMenuItem
                                onClick={() => handleDeleteCategory(category)}
                                className={`flex items-center gap-2 px-2.5 py-1.5 text-xs font-semibold cursor-pointer rounded-lg transition-colors ${
                                  isDark
                                    ? 'text-rose-400 hover:bg-rose-500/20 hover:text-rose-300 focus:bg-rose-500/20 focus:text-rose-300'
                                    : 'text-rose-600 hover:bg-rose-50 hover:text-rose-700 focus:bg-rose-50 focus:text-rose-700'
                                }`}
                              >
                                <Trash2 className="w-3.5 h-3.5 text-rose-500" />
                                <span>{t('common.actionsList.delete')}</span>
                              </DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* ── ADVANCED PAGINATION ── */}
        {filteredCategories.length > 0 && (
          <div className={`flex items-center justify-between px-4 py-2.5 border-t ${isDark ? 'border-slate-700/40' : 'border-slate-200'}`}>
            <div className="flex items-center gap-3">
              <span className={`text-[10px] ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                Showing {startItem}-{endItem} of {filteredCategories.length}
              </span>
              <div className={`flex items-center gap-1.5 text-[10px] ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                <span>Rows:</span>
                <select value={rowsPerPage} onChange={(e) => setRowsPerPage(Number(e.target.value))}
                  className={`px-1.5 py-0.5 text-[10px] border rounded transition-colors focus:outline-none focus:ring-1 focus:ring-orange-500/50 ${
                    isDark ? 'bg-slate-800 border-slate-700 text-white' : 'bg-white border-slate-200 text-slate-900'
                  }`}>
                  {ROWS_PER_PAGE_OPTIONS.map((n) => (<option key={n} value={n}>{n}</option>))}
                </select>
              </div>
            </div>
            <div className="flex items-center gap-0.5">
              <button onClick={() => setCurrentPage(1)} disabled={currentPage === 1}
                className={`p-1.5 rounded transition-colors disabled:opacity-30 ${isDark ? 'text-slate-400 hover:text-white hover:bg-slate-700' : 'text-slate-500 hover:text-slate-900 hover:bg-slate-100'}`} title="First page">
                <ChevronsLeft className="w-3.5 h-3.5" />
              </button>
              <button onClick={() => setCurrentPage(p => Math.max(1, p - 1))} disabled={currentPage === 1}
                className={`p-1.5 rounded transition-colors disabled:opacity-30 ${isDark ? 'text-slate-400 hover:text-white hover:bg-slate-700' : 'text-slate-500 hover:text-slate-900 hover:bg-slate-100'}`} title="Previous page">
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                const start = Math.max(1, Math.min(currentPage - 2, totalPages - 4));
                const page = start + i;
                if (page > totalPages) return null;
                return (
                  <button key={page} onClick={() => setCurrentPage(page)}
                    className={`w-7 h-7 text-[10px] font-semibold rounded transition-all ${
                      page === currentPage
                        ? 'bg-orange-500 text-white shadow-md shadow-orange-500/20'
                        : isDark ? 'text-slate-300 hover:bg-slate-700' : 'text-slate-600 hover:bg-slate-100'
                    }`}>{page}</button>
                );
              })}
              <button onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))} disabled={currentPage === totalPages}
                className={`p-1.5 rounded transition-colors disabled:opacity-30 ${isDark ? 'text-slate-400 hover:text-white hover:bg-slate-700' : 'text-slate-500 hover:text-slate-900 hover:bg-slate-100'}`} title="Next page">
                <ChevronRightIcon className="w-3.5 h-3.5" />
              </button>
              <button onClick={() => setCurrentPage(totalPages)} disabled={currentPage === totalPages}
                className={`p-1.5 rounded transition-colors disabled:opacity-30 ${isDark ? 'text-slate-400 hover:text-white hover:bg-slate-700' : 'text-slate-500 hover:text-slate-900 hover:bg-slate-100'}`} title="Last page">
                <ChevronsRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Modals */}
      <CategoryFormModal
        isOpen={isFormModalOpen}
        onClose={() => setIsFormModalOpen(false)}
        onSave={handleSaveCategory}
        category={selectedCategory}
        categories={categories}
        isSubmitting={isSavingCategory}
      />
      <DeleteConfirmationModal
        isOpen={isDeleteModalOpen}
        onCancel={() => setIsDeleteModalOpen(false)}
        onConfirm={handleConfirmDelete}
        isLoading={isDeletingCategory}
        title={t('categories.deleteCategory')}
        message={t('categories.deleteConfirmationMessage', { name: selectedCategory?.name })}
      />
      <CategoryProductsModal
        isOpen={categoryProductsModalCategory !== null}
        category={categoryProductsModalCategory}
        onClose={() => setCategoryProductsModalCategory(null)}
      />

      {/* ── Large Photo Hover Preview Portal ── */}
      <CategoryHoverPreview
        data={hoverData}
        position={hoverPos}
        isVisible={isHoverVisible}
      />
    </div>
  );
};

export default Categories;