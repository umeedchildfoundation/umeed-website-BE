import Joi from 'joi';

export const applicationValidators = {
  submit: Joi.object({
    full_name: Joi.string().trim().required(),
    email: Joi.string().trim().email().required(),
    phone: Joi.string().trim().allow('', null).optional(),
    age: Joi.number().integer().optional(),
    gender: Joi.string().optional(),
    address: Joi.string().optional(),
    occupation: Joi.string().optional(),
    availability: Joi.string().optional(),
    motivation: Joi.string().optional(),
    skills_subjects: Joi.alternatives()
      .try(Joi.string(), Joi.array().items(Joi.string()))
      .optional(),
    preferred_languages: Joi.alternatives()
      .try(Joi.string(), Joi.array().items(Joi.string()))
      .optional(),
    status: Joi.string().valid('pending', 'approved', 'rejected', 'inactive').optional(),
  }),

  updateStatus: Joi.object({
    status: Joi.string().valid('pending', 'approved', 'rejected', 'inactive').required(),
  }),
};
