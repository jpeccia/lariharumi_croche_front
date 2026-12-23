import axios, { AxiosError } from 'axios';
import { env } from '../env';
import { showNetworkError, showServerError, showAuthError } from '../utils/toast';
import { useAuthStore } from '../store/authStore';
import { 
  PaginatedResponse, 
  UploadResponse, 
  UploadProgress, 
  SearchResponse,
  PaginationConfig,
  UploadConfig,
  ApiError 
} from '../types/api';
import { Product } from '../types/product';
import { Promotion } from '../types/promotion';

declare module 'axios' {
  export interface AxiosRequestConfig {
    skipErrorToast?: boolean;
    // Marca uma requisição que já tentou renovar o token, para evitar loop de refresh.
    _retry?: boolean;
  }
}

interface ErrorResponse {
  message?: string;
  code?: string;
}

const api = axios.create({
  baseURL: env.VITE_API_BASE_URL,
});

// API pública sem autenticação
const publicApiInstance = axios.create({
  baseURL: env.VITE_API_BASE_URL,
});

// Interceptor para adicionar token de autenticação (apenas para API administrativa)
api.interceptors.request.use((config) => {
  const token = useAuthStore.getState().token;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

/**
 * Renova o par de tokens usando o refresh token guardado.
 * Usa uma instância axios "crua" (sem interceptors) para evitar recursão,
 * e compartilha a mesma promessa entre requisições concorrentes para que
 * um único refresh atenda a todas as chamadas que falharam com 401 ao mesmo tempo.
 */
let refreshPromise: Promise<string> | null = null;

async function refreshAccessToken(): Promise<string> {
  const { refreshToken } = useAuthStore.getState();
  if (!refreshToken) {
    throw new Error('Sem refresh token');
  }

  const response = await axios.post(
    `${env.VITE_API_BASE_URL}/auth/refresh`,
    { refreshToken }
  );

  const newToken: string | undefined = response.data?.token ?? response.data?.accessToken;
  const newRefreshToken: string | undefined = response.data?.refreshToken;
  if (!newToken) {
    throw new Error('Refresh sem token válido');
  }

  useAuthStore.getState().setTokens(newToken, newRefreshToken);
  return newToken;
}

// Interceptor para tratamento de erros (API administrativa)
api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const apiError: ApiError = (error.response?.data as ApiError) || {
      code: 'UNKNOWN_ERROR',
      message: error.message || 'Erro na requisição',
      timestamp: new Date().toISOString(),
      retryable: false
    };

    const originalRequest = error.config;
    const status = error.response?.status;
    const skipErrorToast = originalRequest?.skipErrorToast;

    // Tenta renovar o token automaticamente no 401 (uma vez por requisição),
    // exceto nas próprias rotas de autenticação (login/refresh), e repete a chamada.
    const isAuthEndpoint = originalRequest?.url?.includes('/auth/');
    if (
      status === 401 &&
      originalRequest &&
      !originalRequest._retry &&
      !isAuthEndpoint &&
      useAuthStore.getState().refreshToken
    ) {
      originalRequest._retry = true;
      try {
        refreshPromise = refreshPromise ?? refreshAccessToken();
        const newToken = await refreshPromise;
        refreshPromise = null;

        // Garante o token novo no header; o interceptor de request também o
        // reinjeta a partir do store ao repetir a chamada.
        if (originalRequest.headers) {
          originalRequest.headers.Authorization = `Bearer ${newToken}`;
        }
        return api(originalRequest);
      } catch (refreshError) {
        refreshPromise = null;
        useAuthStore.getState().logout();
        if (!skipErrorToast) {
          showAuthError();
        }
        return Promise.reject(refreshError);
      }
    }

    if (status === 401) {
      useAuthStore.getState().logout();
      if (!skipErrorToast) {
        showAuthError();
      }
    } else if (status !== undefined && status >= 500) {
      if (!skipErrorToast) {
        showServerError();
      }
    } else if (status !== undefined && status >= 400) {
      if (!skipErrorToast) {
        showServerError();
      }
    } else if (!navigator.onLine) {
      if (!skipErrorToast) {
        showNetworkError();
      }
    }

    return Promise.reject(new Error(apiError.message || 'Erro na requisição'));
  }
);

// Interceptor para tratamento de erros (API pública)
publicApiInstance.interceptors.response.use(
  (response) => response,
  (error) => {
    const apiError: ApiError = error.response?.data || {
      code: 'UNKNOWN_ERROR',
      message: error.message || 'Erro na requisição',
      timestamp: new Date().toISOString(),
      retryable: false
    };

    const skipErrorToast = error.config?.skipErrorToast;

    if (error.response?.status >= 500) {
      if (!skipErrorToast) {
        showServerError();
      }
    } else if (error.response?.status >= 400) {
      if (!skipErrorToast) {
        showServerError();
      }
    } else if (!navigator.onLine) {
      if (!skipErrorToast) {
        showNetworkError();
      }
    }
    
    return Promise.reject(new Error(apiError.message || 'Erro na requisição'));
  }
);

// Interface para resposta de login
interface LoginResponse {
  token: string;
  accessToken?: string;
  refreshToken?: string;
  expiresIn?: number;
  user?: {
    ID: number;
    email: string;
    name: string;
    role: string;
  };
}

// Funções de autenticação
export const authApi = {
  login: async (email: string, password: string): Promise<LoginResponse> => {
    const response = await api.post('/auth/login', { email, password });
    return response.data;
  },
};

/**
 * Parses and normalizes raw image URLs from the API.
 * Handles arrays of strings, comma-separated strings, and prepends the API base URL for relative paths.
 * 
 * @param rawData - The raw data containing image URLs.
 * @param baseUrl - The base URL of the API.
 * @returns An array of normalized absolute image URL strings.
 */
export function parseImageUrls(rawData: unknown, baseUrl: string): string[] {
  if (!rawData) {
    return [];
  }

  let urls: string[] = [];

  if (Array.isArray(rawData)) {
    urls = rawData.flatMap((item) => {
      if (typeof item === 'string') {
        return item.split(',').map((s) => s.trim()).filter(Boolean);
      }
      return [];
    });
  } else if (typeof rawData === 'string') {
    urls = rawData.split(',').map((s) => s.trim()).filter(Boolean);
  }

  return urls.map((url) => {
    if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:')) {
      return url;
    }
    const normalizedUrl = url.startsWith('/') ? url : `/${url}`;
    return `${baseUrl}${normalizedUrl}`;
  });
}

// Funções públicas (sem autenticação)
export const publicApi = {
  // Buscar produtos com paginação (público)
  searchProducts: async (query: string, config: PaginationConfig = { page: 1, limit: 10 }): Promise<Product[] | SearchResponse<Product>> => {
    const params = new URLSearchParams({
      search: query,
      page: config.page.toString(),
      limit: config.limit.toString(),
    });

    const response = await publicApiInstance.get(`/products/search?${params.toString()}`);
    return response.data;
  },

  // Obter produtos por página (público)
  getProductsByPage: async (categoryId: number | null, config: PaginationConfig = { page: 1, limit: 10 }): Promise<Product[] | PaginatedResponse<Product>> => {
    if (categoryId) {
      // Produtos por categoria: array simples (sem paginação)
      const response = await publicApiInstance.get(`/products/category/${categoryId}`);
      return response.data;
    } else {
      // Lista geral: paginada
      const params = new URLSearchParams({
        page: config.page.toString(),
        limit: config.limit.toString(),
      });

      const response = await publicApiInstance.get(`/products?${params.toString()}`);
      return response.data;
    }
  },

  // Obter todas as categorias (público)
  getCategories: async () => {
    const response = await publicApiInstance.get('/categories');
    return response.data;
  },

  // Obter imagens de um produto (público)
  getProductImages: async (productId: number) => {
    try {
      const response = await publicApiInstance.get(`/products/${productId}/images`, {
        skipErrorToast: true
      });

      if (response.data) {
        return parseImageUrls(response.data, env.VITE_API_BASE_URL);
      }

      console.error("Nenhuma imagem encontrada para este produto");
      return [];
    } catch (error) {
      console.error("Erro ao buscar imagens do produto:", error);
      return [];
    }
  },

  /**
   * Retrieves and normalizes the category image URL for public clients.
   * 
   * @param categoryId - The unique identifier of the category.
   * @returns A promise resolving to the normalized absolute category image URL.
   */
  getCategoryImage: async (categoryId: number) => {
    if (!categoryId) {
      console.error("ID da categoria não definido");
      return "";
    }

    try {
      const response = await publicApiInstance.get(`/categories/${categoryId}/image`, {
        skipErrorToast: true
      });
      const imageUrl = response.data?.imageUrl;
      if (imageUrl && !imageUrl.startsWith("http") && !imageUrl.startsWith("data:")) {
        const baseUrl = env.VITE_API_BASE_URL;
        const normalizedUrl = imageUrl.startsWith("/") ? imageUrl : `/${imageUrl}`;
        return `${baseUrl}${normalizedUrl}`;
      }
      return imageUrl || "";
    } catch (error) {
      console.error("Erro ao buscar imagem da categoria:", error);
      throw new Error("Falha ao buscar imagem da categoria");
    }
  },

  // Obter promoção pública (sem autenticação)
  getPromotion: async (): Promise<Promotion | null> => {
    // Tratar 204/404/500 como sucesso silencioso para não exibir toast ao usuário
    const response = await publicApiInstance.get('/promotion', {
      validateStatus: (status) => (status >= 200 && status < 300) || status === 404 || status === 204 || status === 500,
    });
    if (response.status === 204 || response.status === 404 || response.status === 500) {
      return null;
    }
    return response.data || null;
  },
};

// Funções administrativas
export const adminApi = {
  // Criar um produto
  createProduct: async (productData: { name: string; description: string; price: number | string; categoryId: number | string }) => {
    const dataToSend = {
      name: productData.name,
      description: productData.description,
      price: productData.price,
      categoryId: Number(productData.categoryId),
    };
  
    const response = await api.post('/products', dataToSend);
    return response.data;
  },

  // Criar uma categoria
  createCategory: async (categoryData: { name: string }) => {
    const response = await api.post('/categories', categoryData);
    return response.data;
  },

  // Obter todas as categorias
  getCategories: async () => {
    const response = await api.get('/categories');
    return response.data;
  },

  // Obter todos os produtos (com paginação melhorada)
  getProductsByPage: async (categoryId: number | null, config: PaginationConfig = { page: 1, limit: 12 }): Promise<Product[] | PaginatedResponse<Product>> => {
    // Garantir que config tem valores padrão válidos
    const safeConfig = {
      page: config?.page || 1,
      limit: config?.limit || 12,
      sortBy: config?.sortBy,
      sortOrder: config?.sortOrder
    };

    const params = new URLSearchParams({
      page: safeConfig.page.toString(),
      limit: safeConfig.limit.toString(),
    });

    if (safeConfig.sortBy) {
      params.append('sortBy', safeConfig.sortBy);
    }
    if (safeConfig.sortOrder) {
      params.append('sortOrder', safeConfig.sortOrder);
    }

    const url = categoryId
      ? `/products/category/${categoryId}?${params.toString()}`
      : `/products?${params.toString()}`;
  
    const response = await api.get(url);
    return response.data;
  },

  // Buscar produtos com paginação
  searchProducts: async (query: string, config: PaginationConfig = { page: 1, limit: 12 }): Promise<SearchResponse<Product>> => {
    // Garantir que config tem valores padrão válidos
    const safeConfig = {
      page: config?.page || 1,
      limit: config?.limit || 12,
      sortBy: config?.sortBy,
      sortOrder: config?.sortOrder
    };

    const params = new URLSearchParams({
      search: query,
      page: safeConfig.page.toString(),
      limit: safeConfig.limit.toString(),
    });

    if (safeConfig.sortBy) {
      params.append('sortBy', safeConfig.sortBy);
    }
    if (safeConfig.sortOrder) {
      params.append('sortOrder', safeConfig.sortOrder);
    }

    const response = await api.get(`/products/search?${params.toString()}`);
    return response.data;
  },

  // Atualizar um produto existente
  updateProduct: async (productId: number, data: Record<string, unknown>) => {
    const response = await api.patch(`/products/${productId}`, data);
    return response.data;
  },

  // Atualizar uma categoria existente
  updateCategory: async (categoryId: number, categoryData: { name: string }) => {
    const response = await api.put(`/categories/${categoryId}`, categoryData);
    return response.data;
  },

  uploadProductImages: async (files: File[], productId: number, config?: UploadConfig): Promise<UploadResponse> => {
    const maxFileSize = config?.maxFileSize || 5 * 1024 * 1024;
    const allowedTypes = config?.allowedTypes || ['image/jpeg', 'image/png', 'image/webp'];
    
    for (const file of files) {
      if (file.size > maxFileSize) {
        throw new Error(`Arquivo ${file.name} é muito grande (máximo ${Math.round(maxFileSize / 1024 / 1024)}MB)`);
      }
      if (!allowedTypes.includes(file.type)) {
        throw new Error(`Arquivo ${file.name} tem formato não suportado`);
      }
    }

    const allUrls: string[] = [];
    const allFiles: any[] = [];
    let lastResponse: any = null;

    try {
      for (const file of files) {
        const formData = new FormData();
        formData.append("images[]", file);

        const response = await api.post(`/products/${productId}/upload-images`, formData, {
          headers: {
            'Content-Type': 'multipart/form-data',
          },
          timeout: 60000,
        });

        const responseData = response.data;
        lastResponse = responseData;

        if (Array.isArray(responseData)) {
          allUrls.push(...responseData);
        } else if (responseData && typeof responseData === 'object') {
          if (Array.isArray(responseData.files)) {
            allFiles.push(...responseData.files);
            responseData.files.forEach((f: any) => {
              if (f.url) allUrls.push(f.url);
            });
          }
          if (Array.isArray(responseData.imageUrls)) {
            allUrls.push(...responseData.imageUrls);
          }
          if (Array.isArray(responseData.urls)) {
            allUrls.push(...responseData.urls);
          }
        }
      }

      if (Array.isArray(lastResponse)) {
        return allUrls as any;
      } else if (lastResponse && typeof lastResponse === 'object') {
        return {
          ...lastResponse,
          files: allFiles,
          imageUrls: allUrls,
          urls: allUrls,
        } as any;
      }
      return lastResponse;
    } catch (error: unknown) {
      console.error("Erro ao enviar as imagens:", error);
      
      const axiosError = error as AxiosError;
      if (axiosError.response?.status === 413) {
        throw new Error('Arquivo muito grande');
      } else if (axiosError.response?.status === 415) {
        throw new Error('Formato de arquivo não suportado');
      } else if (axiosError.response?.status === 500) {
        throw new Error('Erro interno do servidor. Tente novamente mais tarde.');
      } else {
        throw new Error((axiosError.response?.data as ErrorResponse)?.message || 'Falha ao fazer upload das imagens');
      }
    }
  },

  // Verificar progresso do upload
  getUploadProgress: async (productId: number, uploadId: string): Promise<UploadProgress> => {
    try {
      const response = await api.get(`/products/${productId}/upload-progress/${uploadId}`);
      return response.data;
    } catch (error) {
      console.error("Erro ao verificar progresso do upload:", error);
      throw new Error("Falha ao verificar progresso do upload");
    }
  },

  // Upload de imagens em paralelo (nova funcionalidade)
  uploadProductImagesParallel: async (files: File[], productId: number, config: UploadConfig = {
    maxFileSize: 5 * 1024 * 1024, // 5MB
    allowedTypes: ['image/jpeg', 'image/png', 'image/webp'],
    maxFiles: 10,
    parallelUploads: 3,
    retryAttempts: 3,
    retryDelay: 1000
  }): Promise<UploadResponse> => {
    // Validação de arquivos
    if (files.length > config.maxFiles) {
      throw new Error(`Máximo de ${config.maxFiles} arquivos permitidos`);
    }

    for (const file of files) {
      if (file.size > config.maxFileSize) {
        throw new Error(`Arquivo ${file.name} excede o tamanho máximo de ${config.maxFileSize / 1024 / 1024}MB`);
      }
      if (!config.allowedTypes.includes(file.type)) {
        throw new Error(`Tipo de arquivo ${file.type} não é permitido`);
      }
    }

    const formData = new FormData();
    files.forEach((file) => {
      formData.append("images[]", file);
    });

    try {
      const response = await api.post(`/products/${productId}/upload-images`, formData, {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
        timeout: 60000, // 60 segundos para uploads paralelos
      });
      
      return response.data;
    } catch (error) {
      console.error("Erro ao enviar as imagens em paralelo:", error);
      throw new Error("Falha ao fazer upload das imagens");
    }
  },

  // Upload de imagem de categoria
  uploadCategoryImage: async (file: File, categoryId: number) => {
    const formData = new FormData();
    formData.append('image', file);

    try {
      const response = await api.post(`/categories/${categoryId}/upload-image`, formData);

      if (response.data?.imageUrl) {
        return response.data.imageUrl;
      } else {
        console.error('Resposta do servidor não contém a URL da imagem');
        throw new Error('URL da imagem não encontrada');
      }
    } catch (error) {
      console.error('Erro ao enviar a imagem:', error);
      throw new Error('Falha ao fazer upload da imagem');
    }
  },

  // Deletar um produto
  deleteProduct: async (productId: number) => {
    await api.delete(`/products/${productId}`);
  },

  // Deletar imagem de produto
  deleteProductImage: async (productId: number, imageIndex: number) => {
    try {
      const response = await api.delete(`/products/${productId}/images/${imageIndex}`);
      return response.data;
    } catch (error: unknown) {
      console.error('Erro ao deletar imagem:', error);
      
      // Tratamento específico de erros
      const axiosError = error as AxiosError;
      if (axiosError.response?.status === 404) {
        throw new Error('Imagem não encontrada');
      } else if (axiosError.response?.status === 500) {
        throw new Error('Erro interno do servidor. Tente novamente mais tarde.');
      } else if (axiosError.response?.status === 403) {
        throw new Error('Sem permissão para deletar esta imagem');
      } else {
        throw new Error((axiosError.response?.data as ErrorResponse)?.message || 'Erro ao deletar imagem');
      }
    }
  },

  // Deletar uma categoria
  deleteCategory: async (categoryId: number) => {
    const response = await api.delete(`/categories/${categoryId}`);
    return response.data;
  },

  // Obter imagens de um produto
  getProductImages: async (productId: number) => {
    try {
      const response = await api.get(`/products/${productId}/images`, {
        skipErrorToast: true
      });

      if (response.data) {
        return parseImageUrls(response.data, env.VITE_API_BASE_URL);
      }

      console.error("Nenhuma imagem encontrada para este produto");
      return [];
    } catch (error) {
      console.error("Erro ao buscar imagens do produto:", error);
      return [];
    }
  },

  // Atualizar promoção (admin)
  updatePromotion: async (promotion: Promotion): Promise<Promotion> => {
    const response = await api.put('/promotion', promotion);
    return response.data;
  },
};


/**
 * Retrieves and normalizes the category image URL for administrative clients.
 * 
 * @param categoryId - The unique identifier of the category.
 * @returns A promise resolving to the normalized absolute category image URL.
 */
export const getCategoryImage = async (categoryId: number) => {
  if (!categoryId) {
    console.error("ID da categoria não definido");
    return "";
  }

  try {
    const response = await api.get(`/categories/${categoryId}/image`, {
      skipErrorToast: true
    });

    const imageUrl = response.data?.imageUrl;
    if (imageUrl && !imageUrl.startsWith("http") && !imageUrl.startsWith("data:")) {
      const baseUrl = env.VITE_API_BASE_URL;
      const normalizedUrl = imageUrl.startsWith("/") ? imageUrl : `/${imageUrl}`;
      return `${baseUrl}${normalizedUrl}`;
    }
    return imageUrl || "";
  } catch (error) {
    console.error("Erro ao buscar imagem da categoria:", error);
    throw new Error("Falha ao buscar imagem da categoria");
  }
};


export default api;
