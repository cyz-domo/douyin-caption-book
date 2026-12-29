export interface WorkRow {
	aweme_id: string;
	aweme_type: string;
	source_url: string;
	author_id: string;
	author_name: string;
	author_avatar: string;
	raw_desc: string;
	title: string;
	cover_url: string;
	cover_path: string;
	images_json: string;
	create_time: number;
	collected_at: string;
	comment_count?: number;
	published_count?: number;
}

export interface WorkDTO {
	aweme_id: string;
	aweme_type: string;
	source_url: string;
	author_id: string;
	author_name: string;
	author_avatar: string;
	raw_desc: string;
	title: string;
	cover_url: string;
	cover_path: string;
	images: string[];
	create_time: number;
	collected_at: string;
	comment_count?: number;
	published_count?: number;
}

export interface ArticleRow {
	id: number;
	title: string;
	subtitle: string;
	author_name: string;
	cover_path: string;
	clean_tags: number;
	include_images: number;
	auto_paragraph: number;
	paragraph_indent: number;
	is_collection: number;
	created_at: string;
	updated_at: string;
	chapter_count?: number;
}

export interface ChapterJoinedRow extends WorkRow {
	chapter_id: number;
	chapter_order: number;
	custom_title: string;
	custom_content: string;
}

export interface ChapterPreviewRow {
	article_id: number;
	custom_content: string;
	raw_desc: string;
	cover_path: string;
	images_json: string;
}

export interface ChapterDTO extends WorkDTO {
	chapter_id: number;
	chapter_order: number;
	custom_title: string;
	custom_content: string;
	display_title?: string;
	display_content?: string;
	word_count?: number;
	comment_count?: number;
	comments?: CommentNode[];
	loaded?: boolean;
}

export interface ArticleDTO {
	id: number;
	title: string;
	subtitle: string;
	author_name: string;
	cover_path: string;
	clean_tags: boolean;
	include_images: boolean;
	auto_paragraph: boolean;
	paragraph_indent: boolean;
	is_collection: boolean;
	created_at: string;
	updated_at: string;
	chapter_count?: number;
	word_count?: number;
	read_minutes?: number;
	excerpt?: string;
	total_words?: number;
	chapters?: ChapterDTO[];
}

export interface CommentRow {
	cid: string;
	aweme_id: string;
	parent_cid: string;
	reply_to_nickname: string;
	user_nickname: string;
	user_sec_uid: string;
	is_author: number;
	is_pinned: number;
	author_digged: number;
	text: string;
	digg_count: number;
	ip_label: string;
	create_time: number;
	reply_total: number;
	sort_order: number;
}

export interface CommentNode {
	cid: string;
	aweme_id: string;
	parent_cid: string;
	reply_to_nickname: string;
	user_nickname: string;
	user_sec_uid: string;
	is_author: boolean;
	is_pinned: boolean;
	author_digged: boolean;
	text: string;
	digg_count: number;
	ip_label: string;
	create_time: number;
	reply_total: number;
	sort_order: number;
	replies?: CommentNode[];
}

export interface ArticleSummaryDTO {
	id: number;
	title: string;
	subtitle: string;
	author_name: string;
	cover_path: string;
	clean_tags: boolean;
	include_images: boolean;
	auto_paragraph: boolean;
	paragraph_indent: boolean;
	is_collection: boolean;
	created_at: string;
	updated_at: string;
	chapter_count: number;
	total_words: number;
	chapters: Array<{
		chapter_id: number;
		chapter_order: number;
		aweme_id: string;
		title: string;
		display_title: string;
		excerpt: string;
		word_count: number;
		comment_count: number;
		create_time: number;
		loaded: false;
	}>;
}

export interface PublicChapterDTO {
	chapter_id: number;
	chapter_order: number;
	aweme_id: string;
	title: string;
	display_title: string;
	display_content: string;
	word_count: number;
	source_url: string;
	cover_path: string;
	images: string[];
	comment_count: number;
	comments: CommentNode[];
	create_time: number;
	loaded: true;
}
