const { FAQ } = require('../../models');
const { Op } = require('sequelize');

const {
    ValidationError,
    NotFoundError,
    ConflictError
} = require('../../middlewares/universalErrorHandler');

const FAQ_AUDIENCES = Object.freeze(['customer', 'shop', 'all']);

/** "shop" → "shop"; empty → the default; anything else is refused. */
function audienceOf(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const v = String(value).trim().toLowerCase();
    if (!FAQ_AUDIENCES.includes(v)) {
        throw new ValidationError("Audience must be customer, shop or all");
    }
    return v;
}

class FAQService {
    /**
     * Create new FAQ
     * @param {Object} faqData - FAQ data containing question, icon, answer
     * @returns {Object} Created FAQ data
     */
    async createFAQ(faqData) {
        const { question, icon, answer } = faqData;
        const audience = audienceOf(faqData.audience, 'customer');

        // Validate required fields
        if (!question || !question.trim()) {
            throw new ValidationError("Question is required");
        }

        if (!answer || !answer.trim()) {
            throw new ValidationError("Answer is required");
        }

        // Check if FAQ with same question already exists
        const existingFAQ = await FAQ.findOne({
            where: {
                question: question.trim()
            }
        });

        if (existingFAQ) {
            throw new ConflictError("FAQ with this question already exists");
        }

        // Create new FAQ
        const newFAQ = await FAQ.create({
            question: question.trim(),
            icon: icon || null,
            answer: answer.trim(),
            audience,
            status: true
        });

        return newFAQ;
    }

    /**
     * Get all FAQs
     * @param {Object} filters - Optional filters (status)
     * @returns {Array} List of all FAQs
     */
    async getAllFAQs(filters = {}) {
        const whereClause = {};

        // Filter by status if provided
        if (filters.status !== undefined) {
            whereClause.status = filters.status;
        }

        // A reader sees the questions for them and the ones for everyone. "any": every
        // question (the admin page).
        if (filters.audience && filters.audience !== 'any') {
            whereClause.audience = { [Op.in]: [audienceOf(filters.audience, 'customer'), 'all'] };
        }

        const faqs = await FAQ.findAll({
            where: whereClause,
            // Staff questions read top to bottom in the order they were written.
            order: [['createdAt', filters.audience === 'shop' ? 'ASC' : 'DESC'], ['id', filters.audience === 'shop' ? 'ASC' : 'DESC']]
        });

        return faqs;
    }

    /**
     * Get FAQ by ID
     * @param {number} faqId - FAQ ID
     * @returns {Object} FAQ data
     */
    async getFAQById(faqId) {
        if (!faqId) {
            throw new ValidationError("FAQ ID is required");
        }

        const faq = await FAQ.findByPk(faqId);

        if (!faq) {
            throw new NotFoundError("FAQ not found");
        }

        return faq;
    }

    /**
     * Update an existing FAQ
     * @param {number} faqId - FAQ ID
     * @param {Object} faqData - Updated FAQ data
     * @returns {Object} Updated FAQ data
     */
    async updateFAQ(faqId, faqData) {
        const { question, icon, answer, status } = faqData;
        const audience = audienceOf(faqData.audience, undefined);

        if (!faqId) {
            throw new ValidationError("FAQ ID is required");
        }

        const existingFAQ = await FAQ.findByPk(faqId);

        if (!existingFAQ) {
            throw new NotFoundError("FAQ not found");
        }

        // Check if another FAQ with the same question exists
        if (question) {
            const duplicateFAQ = await FAQ.findOne({
                where: {
                    question: question.trim(),
                    id: {
                        [Op.ne]: faqId
                    }
                }
            });

            if (duplicateFAQ) {
                throw new ConflictError("FAQ with this question already exists");
            }
        }

        // Update FAQ
        const updatedFAQ = await existingFAQ.update({
            question: question ? question.trim() : existingFAQ.question,
            icon: icon !== undefined ? icon : existingFAQ.icon,
            answer: answer ? answer.trim() : existingFAQ.answer,
            audience: audience !== undefined ? audience : existingFAQ.audience,
            status: status !== undefined ? status : existingFAQ.status
        });

        return updatedFAQ;
    }

    /**
     * Delete a FAQ (soft delete)
     * @param {number} faqId - FAQ ID
     * @returns {Object} Deletion result
     */
    async deleteFAQ(faqId) {
        if (!faqId) {
            throw new ValidationError("FAQ ID is required");
        }

        const existingFAQ = await FAQ.findByPk(faqId);

        if (!existingFAQ) {
            throw new NotFoundError("FAQ not found");
        }

        // Soft delete (paranoid mode)
        await existingFAQ.destroy();

        return { message: "FAQ deleted successfully" };
    }

    /**
     * Toggle FAQ status
     * @param {number} faqId - FAQ ID
     * @returns {Object} Updated FAQ
     */
    async toggleFAQStatus(faqId) {
        if (!faqId) {
            throw new ValidationError("FAQ ID is required");
        }

        const existingFAQ = await FAQ.findByPk(faqId);

        if (!existingFAQ) {
            throw new NotFoundError("FAQ not found");
        }

        const updatedFAQ = await existingFAQ.update({
            status: !existingFAQ.status
        });

        return updatedFAQ;
    }
}

module.exports = new FAQService();
module.exports.FAQ_AUDIENCES = FAQ_AUDIENCES;

