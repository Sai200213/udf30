import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { QueryDocumentSnapshot, DocumentData } from 'firebase/firestore';
import { Vacancy, UserType, Site } from '../types';
import { getSites } from '../src/services/siteService';
import { defaultFormSections } from '../src/constants/defaults';
import { buildVacancyApplyUrl } from '../src/utils/vacancyUtils';
import { 
    ExternalLink, 
    MapPin, 
    Briefcase, 
    Users, 
    ArrowRight, 
    ChevronDown, 
    ChevronUp, 
    ChevronRight,
    BookOpen, 
    X,
    Clock,
    Search,
    Lock,
    Loader2
} from 'lucide-react';
import PublicHeader from './common/PublicHeader';
import { sanitizeHtml } from '../src/utils/sanitizeHtml';
import PublicFooter from './common/PublicFooter';
import SEOHead from '../src/components/common/SEOHead';
import { useAuth } from '../src/context/AuthContext';

import {
    getBlogPostsPage,
    getBlogPostByIdOrSlug,
    generateBlogSlug,
    sortBlogPosts,
    DEFAULT_BLOG_PAGE_SIZE,
    BlogPost
} from '../src/services/blogService';
import { getWebsiteConfig } from '../src/services/websiteService';

const getFormattedImageUrl = (url?: string) => {
    if (!url) return '';
    const trimmed = url.trim();
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/')) {
        return trimmed;
    }
    return `/${trimmed}`;
};

const BlogsPage: React.FC = () => {
    const navigate = useNavigate();
    const { postId } = useParams<{ postId: string }>();
    const { user } = useAuth();
    const isEmployee = user && user.type === UserType.EMPLOYEE;
    const isStaff = Boolean(user && (user.type === UserType.ADMIN || (user as any).isSuperAdmin || (user as any).type === 'Staff'));

    const [posts, setPosts] = useState<BlogPost[]>([]);
    const [lastBlogDoc, setLastBlogDoc] = useState<QueryDocumentSnapshot<DocumentData> | null>(null);
    const [hasMorePosts, setHasMorePosts] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [vacancies, setVacancies] = useState<Vacancy[]>([]);
    const [sites, setSites] = useState<Site[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [expandedRole, setExpandedRole] = useState<string | null>(null);
    const [selectedPost, setSelectedPost] = useState<BlogPost | null>(null);
    const [isAccessLocked, setIsAccessLocked] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [selectedCategory, setSelectedCategory] = useState('All');
    const loadedAuthStateRef = React.useRef(false);
    const missedSlugRef = React.useRef<string | null>(null);

    const applyResolvedPost = React.useCallback((found: BlogPost | null, forceLocked: boolean = false) => {
        if (forceLocked) {
            setIsAccessLocked(true);
            setSelectedPost(found || {
                id: postId || 'locked',
                category: 'Internal',
                date: '',
                readTime: '',
                title: 'Protected Internal Article',
                excerpt: '',
                content: '',
                isPrivate: true
            });
            document.title = "Access Locked - UDF Security Blogs";
            return;
        }
        if (!found) {
            setSelectedPost(null);
            setIsAccessLocked(false);
            return;
        }
        if (found.isPrivate && !isEmployee && !isStaff) {
            setIsAccessLocked(true);
            setSelectedPost(found);
            document.title = "Access Locked - UDF Security Blogs";
        } else {
            setIsAccessLocked(false);
            setSelectedPost(found);
            document.title = `${found.title} - UDF Security Blogs`;
        }
    }, [isEmployee, isStaff, postId]);

    useEffect(() => {
        document.title = "Security & Compliance Blogs - Unique Delta Force";
        const metaDesc = document.querySelector('meta[name="description"]');
        if (metaDesc) {
            metaDesc.setAttribute('content', 'Read about EPF/ESIC compliance, safety guidelines, and company announcements from the Unique Delta Force security team.');
        }

        window.scrollTo(0, 0);
        loadInitialData();
    }, []);

    // Re-fetch first page once if auth resolves to employee/staff after initial anonymous mount
    useEffect(() => {
        const isAuthed = Boolean(isEmployee || isStaff);
        if (isAuthed && !loadedAuthStateRef.current) {
            loadedAuthStateRef.current = true;
            getBlogPostsPage({ pageSize: DEFAULT_BLOG_PAGE_SIZE })
                .then(page => {
                    setPosts(page.posts);
                    setLastBlogDoc(page.lastDoc);
                    setHasMorePosts(page.hasMore);
                })
                .catch(err => console.error("Failed to refresh authenticated blog posts", err));
        }
    }, [isEmployee, isStaff]);

    // Check parameters to open specific blog post on load (including older posts via direct lookup)
    useEffect(() => {
        if (!postId) {
            missedSlugRef.current = null;
            setSelectedPost(null);
            setIsAccessLocked(false);
            document.title = "Security & Compliance Blogs - Unique Delta Force";
            return;
        }

        const found = posts.find(
            p => p.id === postId || p.slug === postId || generateBlogSlug(p.title) === postId
        );
        if (found) {
            missedSlugRef.current = null;
            applyResolvedPost(found);
            return;
        }

        if (loading || missedSlugRef.current === postId) return;

        let cancelled = false;
        getBlogPostByIdOrSlug(postId).then(res => {
            if (cancelled) return;
            if (res.accessDenied) {
                applyResolvedPost(res.post, true);
                return;
            }
            if (res.post) {
                missedSlugRef.current = null;
                applyResolvedPost(res.post);
                if (!res.post.isPrivate || isEmployee || isStaff) {
                    setPosts(prev => (prev.some(p => p.id === res.post!.id) ? prev : sortBlogPosts([...prev, res.post!])));
                }
            } else {
                missedSlugRef.current = postId;
                applyResolvedPost(null);
            }
        }).catch(err => {
            if (cancelled) return;
            console.error("Failed to fetch blog post:", err);
            missedSlugRef.current = postId;
            applyResolvedPost(null);
        });

        return () => {
            cancelled = true;
        };
    }, [posts, postId, isEmployee, isStaff, loading, applyResolvedPost]);

    // After article mounts on screen, smoothly scroll to top after a short 150ms delay
    useEffect(() => {
        if (selectedPost) {
            const timer = setTimeout(() => {
                window.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
            }, 150);
            return () => clearTimeout(timer);
        }
    }, [selectedPost, postId]);

    // Handle closing the blog reader and navigating back
    const handleClosePost = () => {
        setSelectedPost(null);
        navigate('/blogs');
    };

    const loadInitialData = async () => {
        loadedAuthStateRef.current = Boolean(isEmployee || isStaff);
        setLoading(true);
        setLoadError(false);
        try {
            const [postsPage, vacancyData, sitesData] = await Promise.all([
                getBlogPostsPage({ pageSize: DEFAULT_BLOG_PAGE_SIZE }),
                import('../src/services/vacancyService').then(m => m.getOpenVacancies()).catch(() => []),
                getSites().catch(() => [])
            ]);
            setPosts(postsPage.posts);
            setLastBlogDoc(postsPage.lastDoc);
            setHasMorePosts(postsPage.hasMore);
            setVacancies(vacancyData);
            setSites(sitesData);
        } catch (err) {
            console.error("Failed to load blogs data", err);
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    };

    const handleLoadMore = async () => {
        if (loadingMore || !hasMorePosts || !lastBlogDoc) return;
        setLoadingMore(true);
        try {
            const page = await getBlogPostsPage({
                pageSize: DEFAULT_BLOG_PAGE_SIZE,
                lastDoc: lastBlogDoc
            });
            setPosts(prev => {
                const existingIds = new Set(prev.map(p => p.id));
                const appended = page.posts.filter(p => !existingIds.has(p.id));
                return sortBlogPosts([...prev, ...appended]);
            });
            setLastBlogDoc(page.lastDoc);
            setHasMorePosts(page.hasMore);
        } catch (err) {
            console.error("Failed to load more blog posts", err);
        } finally {
            setLoadingMore(false);
        }
    };

    const groupedVacancies = React.useMemo(() => {
        const groups: { [key: string]: Vacancy[] } = {};
        vacancies.forEach(v => {
            if (!groups[v.title]) groups[v.title] = [];
            groups[v.title].push(v);
        });
        return groups;
    }, [vacancies]);

    const visiblePosts = React.useMemo(() => {
        return posts.filter(post => !post.isPrivate || isEmployee || isStaff);
    }, [posts, isEmployee, isStaff]);

    const filteredPosts = React.useMemo(() => {
        const query = searchQuery.trim().toLowerCase();
        const filtered = visiblePosts.filter(post => {
            const matchesCategory = selectedCategory === 'All' || post.category === selectedCategory;
            if (!matchesCategory) return false;
            if (!query) return true;

            const matchesTitle = post.title?.toLowerCase().includes(query);
            const matchesCategoryName = post.category?.toLowerCase().includes(query);
            const matchesExcerpt = post.excerpt?.toLowerCase().includes(query);

            return matchesTitle || matchesCategoryName || matchesExcerpt;
        });

        // Pinned posts sort to the top
        return filtered.sort((a, b) => {
            const aPinned = a.isPinned ? 1 : 0;
            const bPinned = b.isPinned ? 1 : 0;
            return bPinned - aPinned;
        });
    }, [visiblePosts, searchQuery, selectedCategory]);

    const toggleRole = (role: string) => {
        setExpandedRole(expandedRole === role ? null : role);
    };

    const handleApply = (vacancy: Vacancy) => {
        navigate(buildVacancyApplyUrl(vacancy, sites, defaultFormSections));
    };

    const categories = React.useMemo(() => {
        const cats = new Set(visiblePosts.map(p => p.category));
        return ['All', ...Array.from(cats)];
    }, [visiblePosts]);

    const relatedPosts = React.useMemo(() => {
        if (!selectedPost) return [];
        const sameCategory = visiblePosts.filter(p => p.id !== selectedPost.id && p.category === selectedPost.category);
        if (sameCategory.length < 3) {
            const otherCategory = visiblePosts.filter(p => p.id !== selectedPost.id && p.category !== selectedPost.category);
            return [...sameCategory, ...otherCategory].slice(0, 3);
        }
        return sameCategory.slice(0, 3);
    }, [visiblePosts, selectedPost]);

    if (loading) {
        return (
            <div className="min-h-screen-safe flex items-center justify-center bg-slate-50">
                <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600"></div>
            </div>
        );
    }

    return (
        <div className="min-h-screen-safe bg-slate-50 flex flex-col font-sans">
            <SEOHead
                title={selectedPost ? `${selectedPost.title} | Unique Delta Force Security` : "Security Industry Insights & Guides | UDF Online Blog"}
                description={selectedPost ? (selectedPost.excerpt || selectedPost.title) : "Read security industry management guides, EPF/ESI compliance rules, and workplace safety protocols on UDF Online."}
                canonicalUrl={selectedPost ? `https://udfonline.in/blogs/${selectedPost.slug || generateBlogSlug(selectedPost.title)}` : "https://udfonline.in/blogs"}
                ogImage={selectedPost?.imageUrl ? getFormattedImageUrl(selectedPost.imageUrl) : undefined}
            />
            <PublicHeader />
            <main className="flex-1">

            {selectedPost ? (
                <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 w-full flex-1 animate-in fade-in duration-200">
                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
                        
                        {/* Main Article Content Column */}
                        <article className="lg:col-span-8 space-y-6">
                            {/* Back Button */}
                            <button
                                onClick={handleClosePost}
                                className="flex items-center text-xs font-bold text-slate-600 hover:text-slate-900 transition-colors bg-white border border-slate-200 hover:border-slate-300 px-4 py-2 rounded-xl shadow-sm"
                            >
                                <span className="mr-1">&larr;</span> Back to Articles
                            </button>

                            {/* Metadata Header */}
                            <header className="border-b border-slate-200 pb-4">
                                <div className="flex flex-wrap items-center gap-3 mb-2">
                                    <span className="text-xs font-extrabold uppercase tracking-wider text-blue-700 bg-blue-100/60 px-2.5 py-1 rounded-md">
                                        {selectedPost.category}
                                    </span>
                                    <span className="text-xs text-slate-500 font-semibold">{selectedPost.date}</span>
                                    <span className="text-xs text-slate-400 font-semibold">&bull;</span>
                                    <span className="text-xs text-slate-500 font-semibold flex items-center">
                                        <Clock size={12} className="mr-1" /> {selectedPost.readTime}
                                    </span>
                                </div>
                                <h1 className="text-2xl sm:text-3xl font-black text-slate-900 leading-tight tracking-tight">
                                    {selectedPost.title}
                                </h1>
                            </header>

                            {isAccessLocked ? (
                                <div className="max-w-xl mx-auto text-center py-16 px-4 bg-white border border-slate-200 rounded-3xl shadow-3xs my-6">
                                    <div className="h-14 w-14 rounded-full bg-blue-50 flex items-center justify-center mx-auto mb-4 border border-blue-100">
                                        <Lock className="h-6 w-6 text-blue-600 animate-pulse" />
                                    </div>
                                    <h2 className="text-xl font-extrabold text-slate-900 mb-2">Employee-Only Access</h2>
                                    <p className="text-xs text-slate-500 mb-6 leading-relaxed max-w-sm mx-auto">
                                        This compliance guide contains internal security circulars and private protocols intended only for Unique Delta Force personnel.
                                    </p>
                                    <button
                                        onClick={() => navigate('/login')}
                                        className="bg-blue-600 hover:bg-blue-700 text-white font-extrabold py-3 px-8 rounded-xl text-xs transition-all shadow-sm flex items-center gap-1.5 mx-auto"
                                    >
                                        <Lock size={12} /> Log In as Employee
                                    </button>
                                </div>
                            ) : (
                                <>
                                    {/* Feature Image */}
                                    {selectedPost.imageUrl && (
                                        <div className="h-64 sm:h-96 w-full rounded-3xl overflow-hidden shadow-sm bg-slate-50 mb-6">
                                            <img 
                                                src={getFormattedImageUrl(selectedPost.imageUrl)} 
                                                alt={selectedPost.title} 
                                                className="w-full h-full object-cover"
                                            />
                                        </div>
                                    )}

                                    {/* Content Body */}
                                    <div 
                                        className="prose prose-slate prose-sm sm:prose-base max-w-none text-slate-700 leading-relaxed font-normal bg-white rounded-3xl border border-slate-200 p-6 sm:p-10 shadow-3xs"
                                        dangerouslySetInnerHTML={{ __html: sanitizeHtml(selectedPost.content).replace(/<h1(\b[^>]*)>/gi, '<h2$1>').replace(/<\/h1>/gi, '</h2>') }}
                                    />
                                </>
                            )}

                            {/* Bottom Back Button Action */}
                            <div className="pt-4 flex justify-start">
                                <button
                                    onClick={handleClosePost}
                                    className="bg-slate-900 hover:bg-slate-800 text-white font-bold py-3 px-8 rounded-xl text-xs transition-all shadow-sm flex items-center"
                                >
                                    <span className="mr-1">&larr;</span> Back to Articles
                                </button>
                            </div>
                        </article>

                        {/* Sidebar Column */}
                        <aside className="lg:col-span-4 lg:sticky lg:top-8 space-y-6 w-full">
                            {/* Related Articles Widget */}
                            <div className="bg-white rounded-3xl border border-slate-200 p-6 shadow-3xs">
                                <h3 className="text-sm font-extrabold text-slate-900 border-b border-slate-100 pb-3 mb-4 flex items-center">
                                    <BookOpen size={16} className="mr-2 text-blue-600" /> Related Articles
                                </h3>
                                <div className="space-y-4">
                                {relatedPosts.map(p => (
                                    <a 
                                        key={p.id}
                                        href={`/blogs/${p.slug || generateBlogSlug(p.title)}`}
                                        onClick={(e) => {
                                            e.preventDefault();
                                            setSelectedPost(p);
                                            navigate(`/blogs/${p.slug || generateBlogSlug(p.title)}`);
                                            window.scrollTo(0, 0);
                                        }}
                                        className="group block border-b border-slate-50 last:border-0 pb-3 last:pb-0"
                                    >
                                        <div className="flex gap-3">
                                            {p.imageUrl && (
                                                <div className="h-12 w-12 rounded-lg overflow-hidden flex-shrink-0 bg-slate-100">
                                                    <img src={getFormattedImageUrl(p.imageUrl)} alt={p.title} className="w-full h-full object-cover transition-transform group-hover:scale-105" />
                                                </div>
                                            )}
                                            <div>
                                                <span className="text-[9px] font-extrabold text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded-sm uppercase tracking-wide">
                                                    {p.category}
                                                </span>
                                                <h4 className="text-xs font-bold text-slate-800 leading-snug group-hover:text-blue-600 transition-colors mt-1 line-clamp-2">
                                                    {p.title}
                                                </h4>
                                            </div>
                                        </div>
                                    </a>
                                ))}
                                </div>
                            </div>
                        </aside>

                    </div>
                </div>
            ) : (
                <>
                {/* Banner Section */}
                <div className="bg-slate-900 py-16 text-white text-center relative overflow-hidden">
                    <div className="absolute inset-0 bg-gradient-to-r from-blue-900 to-slate-900 opacity-90"></div>
                    <div className="relative max-w-4xl mx-auto px-4">
                        <span className="text-xs uppercase font-extrabold text-blue-400 tracking-widest bg-blue-500/10 px-3.5 py-1.5 rounded-full border border-blue-400/20">
                            Knowledge & News Hub
                        </span>
                        <h1 className="text-3xl md:text-4xl font-extrabold mt-4 mb-2 tracking-tight">
                            Security Insights & Compliance Guides
                        </h1>
                        <p className="text-slate-300 text-sm max-w-xl mx-auto">
                            Learn about PF/ESI benefits, guarding guidelines, and official corporate updates.
                        </p>
                    </div>
                </div>

                {/* Main Content split layout */}
                <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 w-full flex-1">
                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
                        
                        {/* Full Width Column: Blog list */}
                        <div className="lg:col-span-12 space-y-8">
                            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b pb-4">
                                <div>
                                    <h2 className="text-xl font-bold text-slate-900">Latest Security Guides</h2>
                                    <p className="text-xs text-slate-500 mt-1 font-semibold">EPF/ESI compliance tips and site protocols.</p>
                                </div>
                                
                                {/* Actions wrapper */}
                                <div className="flex flex-wrap items-center gap-3">
                                    {/* Search bar */}
                                    <div className="relative">
                                        <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                                        <input
                                            type="text"
                                            placeholder="Search articles..."
                                            value={searchQuery}
                                            onChange={(e) => setSearchQuery(e.target.value)}
                                            className="pl-9 pr-4 py-2 w-full sm:w-60 text-xs bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white"
                                        />
                                    </div>
                                </div>
                            </div>

                            {/* Category filter tabs */}
                            <div className="flex overflow-x-auto pb-1 gap-2 no-scrollbar">
                                {categories.map(cat => (
                                    <button
                                        key={cat}
                                        onClick={() => setSelectedCategory(cat)}
                                        className={`px-4 py-1.5 rounded-full text-xs font-bold whitespace-nowrap transition-all border ${
                                            selectedCategory === cat
                                                ? 'bg-blue-600 border-blue-600 text-white shadow-sm'
                                                : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                                        }`}
                                    >
                                        {cat}
                                    </button>
                                ))}
                            </div>

                            {/* Posts listing */}
                            {filteredPosts.length === 0 ? (
                                <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center">
                                    <BookOpen className="h-10 w-10 text-slate-300 mx-auto mb-3" />
                                    {loadError && posts.length === 0 ? (
                                        <>
                                            <p className="text-slate-700 text-sm font-semibold">Could not load articles right now</p>
                                            <p className="text-slate-400 text-xs mt-1">The connection took too long on first load. Please try again.</p>
                                            <button
                                                type="button"
                                                onClick={loadInitialData}
                                                className="mt-4 inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-sm transition-colors"
                                            >
                                                Retry
                                            </button>
                                        </>
                                    ) : (
                                        <>
                                            <p className="text-slate-500 text-sm font-semibold">No articles found matching search</p>
                                            <p className="text-slate-400 text-xs mt-1">Try updating your filters or search query.</p>
                                        </>
                                    )}
                                </div>
                            ) : (
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                                    {filteredPosts.map(post => (
                                        <a
                                            key={post.id}
                                            href={`/blogs/${post.slug || generateBlogSlug(post.title)}`}
                                            onClick={(e) => {
                                                e.preventDefault();
                                                setSelectedPost(post);
                                                navigate(`/blogs/${post.slug || generateBlogSlug(post.title)}`);
                                            }}
                                            className="bg-white rounded-2xl border border-slate-200 overflow-hidden hover:shadow-md hover:border-slate-300 transition-all duration-300 cursor-pointer flex flex-col justify-between block no-underline text-inherit"
                                        >
                                            <div>
                                                {post.imageUrl && (
                                                    <div className="h-48 w-full overflow-hidden relative">
                                                        <img 
                                                            src={getFormattedImageUrl(post.imageUrl)} 
                                                            alt={post.title} 
                                                            className="w-full h-full object-cover transition-transform duration-500 hover:scale-105"
                                                            loading="lazy"
                                                        />
                                                        <div className="absolute top-4 left-4">
                                                            <span className="text-xs font-extrabold uppercase tracking-wider text-blue-700 bg-white/95 backdrop-blur-sm px-2.5 py-1 rounded-md shadow-sm">
                                                                {post.category}
                                                            </span>
                                                        </div>
                                                    </div>
                                                )}
                                                <div className="p-6">
                                                    {!post.imageUrl && (
                                                        <div className="flex items-center justify-between mb-3">
                                                            <span className="text-xs font-extrabold uppercase tracking-wider text-blue-700 bg-blue-100/60 px-2 py-0.5 rounded-md">
                                                                {post.category}
                                                            </span>
                                                            <span className="text-xs text-slate-600 font-semibold">{post.date}</span>
                                                        </div>
                                                    )}
                                                    {post.imageUrl && (
                                                        <div className="mb-2">
                                                            <span className="text-xs text-slate-600 font-semibold">{post.date}</span>
                                                        </div>
                                                    )}
                                                    <h3 className="text-base font-bold text-slate-900 line-clamp-2 mb-2 leading-snug">
                                                        {post.title}
                                                    </h3>
                                                    <p className="text-slate-500 text-xs leading-relaxed line-clamp-3 mb-2">
                                                        {post.excerpt}
                                                    </p>
                                                </div>
                                            </div>
                                            <div className="mx-6 pb-6 pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-600 font-bold">
                                                <span className="flex items-center"><Clock size={12} className="mr-1" /> {post.readTime}</span>
                                                <span className="text-blue-600 flex items-center hover:underline">Read Article <ArrowRight size={12} className="ml-1" /></span>
                                            </div>
                                        </a>
                                    ))}
                                </div>
                            )}

                            {/* Pagination Controls */}
                            {hasMorePosts ? (
                                <div className="flex flex-col items-center gap-2 pt-2">
                                    <button
                                        type="button"
                                        onClick={handleLoadMore}
                                        disabled={loadingMore}
                                        className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-white border border-slate-200 hover:border-blue-300 hover:bg-blue-50/40 text-slate-800 text-xs font-extrabold shadow-sm transition-all disabled:opacity-60 disabled:cursor-not-allowed"
                                    >
                                        {loadingMore ? (
                                            <>
                                                <Loader2 size={14} className="animate-spin text-blue-600" />
                                                Loading older articles...
                                            </>
                                        ) : (
                                            <>
                                                Load More Articles
                                                <ChevronDown size={14} className="text-blue-600" />
                                            </>
                                        )}
                                    </button>
                                    {(searchQuery.trim() !== '' || selectedCategory !== 'All') && (
                                        <p className="text-[11px] text-slate-500 font-medium text-center">
                                            Showing matches from loaded articles — click Load More to search older posts.
                                        </p>
                                    )}
                                </div>
                            ) : visiblePosts.length > DEFAULT_BLOG_PAGE_SIZE ? (
                                <p className="text-center text-xs text-slate-400 font-semibold pt-2">
                                    All {visiblePosts.length} articles loaded
                                </p>
                            ) : null}
                        </div>
                    </div>
                </div>
                </>
            )}
            </main>

            <PublicFooter />
        </div>
    );
};

export default BlogsPage;
